// One file reader for this Studio's own folders AND a paired machine's shared folders, in the shape of node:fs/promises (the parts the
// place readers use: realpath, stat, lstat, readdir, readFile). A path under MACHINE_PREFIX is a paired machine's folder:
//   /.openrig-machine/<machine id>/<root name, encoded>/<path inside that root>
// and is read through home's Core and its host read-through (GET /api/files/list and /api/files/read with ?host=<id>, both on Core's
// read-through allowlist), so the machine's own Core decides what it shares (its file allowlist and path checks answer each read).
// Every other path is this machine's disk, exactly as node:fs/promises reads it. Read only: nothing here writes, and no raw bytes cross
// (a machine's text files only; a binary or a truncated read is an error, never partial text).
// A listing and a read are kept READ_TTL_MS (one Work page reads the same folders many times), bounded by count; a failed one is not kept.
import nodeFs from "node:fs/promises";
import nodePath from "node:path";
import { HOST_ID, ROOT, readFailureOf } from "../machinefiles.mjs";

export const MACHINE_PREFIX = "/.openrig-machine/";
export const READ_TTL_MS = 30_000;
export let READ_MS = 8000;
/** Tests: a shorter wait for a machine's answer. @param {number} ms */
export const setReadMs = (ms) => { READ_MS = ms; };
const KEEP_MAX = 4000;

/** @type {((p: string) => Promise<any>) | null} */
let coreGet = null;
/** Where a paired machine's reads go: home Core's GET ({status, body}). null: a machine path is never readable. Kept reads stay: they
 *  don't depend on which function asked (each request's daemon may be a new one). @param {any} get */
export function setMachineReads(get) { coreGet = typeof get === "function" ? get : null; }

/** A paired machine's shared folder as a path this reader takes. @param {string} machine @param {string} root */
export function machineBase(machine, root) {
  if (!HOST_ID.test(String(machine)) || !ROOT.test(String(root))) return null;
  return `${MACHINE_PREFIX}${machine}/${encodeURIComponent(root)}`;
}
/** { machine, root, rel } for a machine path (rel "" is the folder itself), else null. A path that leaves its folder is no path.
 *  @param {string} p */
export function machinePathOf(p) {
  if (typeof p !== "string" || !p.startsWith(MACHINE_PREFIX)) return null;
  const norm = nodePath.posix.normalize(p);
  if (!norm.startsWith(MACHINE_PREFIX)) return null;
  const segs = norm.slice(MACHINE_PREFIX.length).split("/").filter(Boolean);
  if (segs.length < 2 || !HOST_ID.test(segs[0])) return null;
  let root; try { root = decodeURIComponent(segs[1]); } catch { return null; }
  if (!ROOT.test(root)) return null;
  return { machine: segs[0], root, rel: segs.slice(2).join("/") };
}

// key -> { at, value: Promise, good?: { v, at } }. A machine that can't be reached (no answer, or Core's 5xx for it) is told apart from
// an answer that says no (a missing file: 404): only the first keeps the last good answer, for KEEP_MS, and marks the machine unread.
const cache = new Map();
export const KEEP_MS = 10 * 60_000;
const reads = new Map();   // machine -> { okAt, downAt, why, down }
/** Record a machine read: ok, or why it couldn't be read ("unreachable" | "older" | "refused"). @param {string} machine @param {boolean} ok @param {string | null} [why] */
export const noteMachineRead = (machine, ok, why = null) => noteRead(machine, ok, why);
// The latest note decides (down), never the clock: a good read and a failed one in the same millisecond still say the failed one.
const noteRead = (machine, ok, why = null) => { const r = reads.get(machine) ?? { okAt: 0, downAt: 0, why: null, down: false }; r.down = !ok; if (ok) r.okAt = Date.now(); else { r.downAt = Date.now(); r.why = why ?? "unreachable"; } reads.set(machine, r);
  if (!ok) for (const w of watchers) w.set(machine, r.why); };
// A scan's own record of the machines it couldn't read: every failed machine read while it watches (a later good read doesn't undo it).
const watchers = new Set();
/** Watch failed machine reads from now until stop(): failed is machine -> why. @returns {{ failed: Map<string, string>, stop: () => void }} */
export function watchMachineFailures() { const failed = new Map(); watchers.add(failed); return { failed, stop: () => { watchers.delete(failed); } }; }
/** When a machine was last read well (ms; 0: never). @param {string} machine */
export const machineOkAt = (machine) => reads.get(machine)?.okAt ?? 0;
/** The machines whose latest read couldn't read them, each with when it was last read well (null: never) and why ("older": a Core that
 *  doesn't carry files across, said as needing a newer OpenRig). @returns {{ machine: string, asOf: string | null, why: string }[]} */
export function machinesUnread() {
  return [...reads].filter(([, r]) => r.down).map(([machine, r]) => ({ machine, asOf: r.okAt ? new Date(r.okAt).toISOString() : null, why: r.why ?? "unreachable" }));
}
/** Why a machine read couldn't read it, by the one classification machinefiles.mjs makes ("unreachable", "older", "refused"), or null
 *  when the machine answered (a missing file, a folder it doesn't share, or no file sharing at all). @param {any} r */
export const machineDown = (r) => { const c = readFailureOf(r); return c === "unreachable" || c === "older" || c === "refused" ? c : null; };
/** Tests: age every kept read past its 30 s, keeping its last good answer (as time passing would). */
export function expireReads() { for (const v of cache.values()) v.at = 0; }
/** Tests: forget every kept read and every machine's read state. */
export function forgetReads() { cache.clear(); reads.clear(); hung.clear(); lanes.clear(); texts.clear(); textBytes = 0; }
/** Tests: how many texts are kept, and their size in characters. */
export const keptTexts = () => ({ n: texts.size, bytes: textBytes });
// A make() that answered without asking the machine (a text kept by its listing) returns { [QUIET]: value }: the answer is kept, but the
// machine isn't noted as read (its listing may be the last good one of a machine now out of reach).
const QUIET = Symbol("quiet");
function kept(key, machine, make) {
  const hit = cache.get(key), now = Date.now();
  if (hit && now - hit.at < READ_TTL_MS) return hit.value;
  if (cache.size >= KEEP_MAX) cache.clear();
  const good = hit?.good;
  const value = make().then((r) => { const quiet = !!r && typeof r === "object" && QUIET in r, v = quiet ? r[QUIET] : r;
    if (!quiet) noteRead(machine, true); cache.set(key, { at: Date.now(), value: Promise.resolve(v), good: { v, at: Date.now() } }); return v; },
    (e) => {
      if (e?.down) noteRead(machine, false, e.down); else noteRead(machine, true);
      // Out of reach: its last good answer, while it's recent; a refusal or a missing file is the answer itself.
      if (e?.down && good && Date.now() - good.at < KEEP_MS) { cache.set(key, { at: Date.now(), value: Promise.resolve(good.v), good }); return good.v; }
      cache.delete(key); throw e;
    });
  cache.set(key, { at: now, value, good });
  return value;
}
const enoent = (p, down = null) => Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: "ENOENT", ...(down ? { down } : {}) });
// A machine whose read ran out of its READ_MS isn't asked again for HUNG_MS: the next reads of it fail at once, as unreachable, instead of
// each waiting READ_MS in turn (a folder's reads, one after another, would otherwise wait 8 s each).
export const HUNG_MS = 30_000;
const hung = new Map();   // machine -> until
// At most PER_MACHINE reads in flight to one machine (6: at 10, a large queue list read through home Core's
// read-through can stop coming back), the rest wait their turn: a Work page can fire
// hundreds of reads at once through home Core's read-through, and one running out of time under that burst would mark the machine hung, so the
// overview would lose its intents and slice stages and the mission page its work. A read's time starts when it's sent, never while it waits.
export const PER_MACHINE = 6;
const lanes = new Map();   // machine -> { n, waiting: [] }
/** Run fn as one of a machine's reads (Work's file reads and its Core reads for that machine share the limit). fn must not itself read
 *  that machine through hostfs or a throttled Core read: holding a turn while waiting for another would deadlock at PER_MACHINE. @template T
 *  @param {string} machine @param {() => Promise<T>} fn @returns {Promise<T>} */
export function throttle(machine, fn) {
  let l = lanes.get(machine); if (!l) { l = { n: 0, waiting: [] }; lanes.set(machine, l); }
  const lane = l;
  return new Promise((resolve, reject) => {
    const go = () => { lane.n++; Promise.resolve().then(fn).then(resolve, reject).finally(() => { lane.n--; const next = lane.waiting.shift(); if (next) next(); }); };
    if (lane.n < PER_MACHINE) go(); else lane.waiting.push(go);
  });
}
async function ask(path, machine) {
  if (!coreGet) return null;
  if ((hung.get(machine) ?? 0) > Date.now()) return null;
  return throttle(machine, async () => {
    if ((hung.get(machine) ?? 0) > Date.now()) return null;   // it ran out of time while this one waited
    let t, timedOut = false; const limit = new Promise((resolve) => { t = setTimeout(() => { timedOut = true; resolve(null); }, READ_MS); });
    try { const r = await Promise.race([coreGet(path).catch(() => null), limit]); if (timedOut) hung.set(machine, Date.now() + HUNG_MS); return r; } finally { clearTimeout(t); }
  });
}
const q = (m) => `root=${encodeURIComponent(m.root)}&path=${encodeURIComponent(m.rel)}&host=${encodeURIComponent(m.machine)}`;
/** The folder's entries as Core lists them: [{ name, type: dir|file|other, size, mtime }]; throws ENOENT when it can't be listed. */
function listOf(m, p) {
  return kept(`l\0${m.machine}\0${m.root}\0${m.rel}`, m.machine, async () => {
    const r = await ask(`/api/files/list?${q(m)}`, m.machine);
    if (r?.status !== 200 || !Array.isArray(r.body?.entries)) throw enoent(p, machineDown(r));
    return r.body.entries.filter((e) => e && typeof e.name === "string" && e.name && !e.name.includes("/"));
  });
}
// A file's text, kept past READ_TTL_MS for as long as its folder's listing shows the same size and modified time: a Work page reads the same
// few hundred SPEC/PROGRESS/PROOF files on every load, and on a fleet each read is a relayed call.
// The listing is read anyway (stat and readdir use it), so an unchanged file costs nothing more. Bounded by count and by size (a
// file over TEXT_KEEP_MAX isn't kept; past TEXTS_BYTES in all, the kept texts are dropped); a file whose listing has no size or time is
// read as before.
export const TEXTS_MAX = 4000, TEXT_KEEP_MAX = 256 * 1024, TEXTS_BYTES = 64 * 1024 * 1024;
const texts = new Map();   // key -> { sig, text }
let textBytes = 0;
const sigOf = (/** @type {any} */ e) => (e && e.type === "file" && Number.isFinite(e.size) && typeof e.mtime === "string" && e.mtime ? `${e.size}\0${e.mtime}` : null);
function textOf(m, p) {
  const key = `${m.machine}\0${m.root}\0${m.rel}`;
  return kept(`r\0${key}`, m.machine, async () => {
    const parent = parentOf(m);
    const sig = sigOf(await listOf(parent, p).then((l) => l.find((x) => x.name === parent.name), () => null));
    const had = sig ? texts.get(key) : null;
    if (had && had.sig === sig) return { [QUIET]: had.text };
    const r = await ask(`/api/files/read?${q(m)}`, m.machine);
    if (r?.status !== 200 || typeof r.body?.content !== "string" || r.body.binary === true || r.body.truncated === true) throw enoent(p, r?.status === 200 ? null : machineDown(r));
    const text = r.body.content;
    if (sig && text.length <= TEXT_KEEP_MAX) {
      if (texts.size >= TEXTS_MAX || textBytes + text.length > TEXTS_BYTES) { texts.clear(); textBytes = 0; }
      textBytes += text.length - (texts.get(key)?.text.length ?? 0); texts.set(key, { sig, text });
    }
    return r.body.content;
  });
}
const parentOf = (m) => { const i = m.rel.lastIndexOf("/"); return { ...m, rel: i < 0 ? "" : m.rel.slice(0, i), name: i < 0 ? m.rel : m.rel.slice(i + 1) }; };
/** A Stats-like answer for a listed entry. "other" (a link Core lists without following) stats as a file when it has a size. */
const statsOf = (e, link = false) => {
  const dir = e.type === "dir" || (e.type === "other" && !Number.isFinite(e.size)), mtimeMs = e.mtime ? Date.parse(e.mtime) || 0 : 0;
  return { isDirectory: () => !link && dir, isFile: () => !link && !dir, isSymbolicLink: () => link, size: Number.isFinite(e.size) ? e.size : 0, mtimeMs, mtime: new Date(mtimeMs) };
};
async function entryOf(p, m) {
  if (!m.rel) return { type: "dir", size: null, mtime: null };
  const parent = parentOf(m);
  const e = (await listOf(parent, p)).find((x) => x.name === parent.name);
  if (!e) throw enoent(p);
  return e;
}

/** A paired machine's folder as its listing says it is now (each entry's name, type, size and modified time), for a reader that keeps
 *  something derived from the folder (a slice's projection) and wants to know it's unchanged. null for this machine's own folders (read
 *  directly, so nothing is kept) or when the folder can't be listed. @param {string} p @returns {Promise<string | null>} */
export async function listingSig(p) {
  const m = machinePathOf(p); if (!m) return null;
  try { return JSON.stringify((await listOf(m, p)).map((e) => [e.name, e.type, e.size ?? null, e.mtime ?? null]).sort()); } catch { return null; }
}
/** node:fs/promises' realpath: a path that isn't there throws, as Work's readers expect ("missing" is told apart from "unreadable" by
 *  it). A machine path is its normalized self once its machine lists it (that machine resolves links on read; a folder's own root is
 *  checked by listing it). @param {string} p @returns {Promise<string>} */
async function realpath(p) {
  const m = machinePathOf(p);
  if (!String(p).startsWith(MACHINE_PREFIX)) return nodeFs.realpath(p);
  if (!m) throw enoent(p);
  if (m.rel) await entryOf(p, m); else await listOf(m, p);
  return nodePath.posix.normalize(p).replace(/\/+$/, "");
}
/** @param {string} p @returns {Promise<any>} */
async function stat(p) {
  const m = machinePathOf(p); if (!m) { if (String(p).startsWith(MACHINE_PREFIX)) throw enoent(p); return nodeFs.stat(p); }
  return statsOf(await entryOf(p, m));
}
/** @param {string} p @returns {Promise<any>} */
async function lstat(p) {
  const m = machinePathOf(p); if (!m) { if (String(p).startsWith(MACHINE_PREFIX)) throw enoent(p); return nodeFs.lstat(p); }
  const e = await entryOf(p, m);
  return statsOf(e, e.type === "other");
}
/** @param {string} p @param {any} [opts] @returns {Promise<any>} */
async function readdir(p, opts) {
  const m = machinePathOf(p); if (!m) { if (String(p).startsWith(MACHINE_PREFIX)) throw enoent(p); return nodeFs.readdir(p, opts); }
  const entries = await listOf(m, p);
  if (!opts?.withFileTypes) return entries.map((e) => e.name);
  // As a local readdir's Dirent: a link is neither a folder nor a file (withFileTypes doesn't follow it).
  return entries.map((e) => ({ name: e.name, isDirectory: () => e.type === "dir", isFile: () => e.type === "file", isSymbolicLink: () => e.type === "other" }));
}
/** @param {any} p @param {any} [enc] @returns {Promise<any>} */
async function readFile(p, enc) {
  const m = machinePathOf(p); if (!m) { if (String(p).startsWith(MACHINE_PREFIX)) throw enoent(p); return nodeFs.readFile(p, enc); }
  if (!m.rel) throw enoent(p);
  const text = await textOf(m, p);
  return enc ? text : Buffer.from(text, "utf8");
}

export default { realpath, stat, lstat, readdir, readFile };
