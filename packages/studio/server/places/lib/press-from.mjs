// The Press on a paired machine (Home's root is that machine's shared folder, m:<machine>:<folder>; press.mjs pressDir): Home's readers
// read a folder on this machine's disk, so the machine's Press is brought into this Studio's data folder, read only, and Home reads that.
// One reader for both: the same link, size and name checks as any Press (press-read.mjs), nothing machine-specific in them.
//   - Read through home's Core (hostfs.mjs, the path Work and Files use): the machine's own Core decides what it shares.
//   - At most once a minute, when Home is opened. A page waits for it a few seconds at most, then shows what's here.
//   - Only what changed is fetched (by size and time); what the machine no longer has goes, but only after a whole, good read of it.
//   - The machine out of reach: what was read last stays, and Home says since when; never a blank page that looks like no Press.
import fs from "node:fs";
import nodePath from "node:path";
import hostfs, { machineBase, setMachineReads, machinesUnread } from "./hostfs.mjs";
import machinesDefault from "../machines.mjs";

export const REFRESH_MS = 60_000;
export const WAIT_MS = 6_000;
/** The most files and folder levels one Press brings over (a Press is days of a few pieces each; a runaway folder is cut short, said). */
export const MAX_FILES = 4000, MAX_DEPTH = 4;
/** At most this many of the machine's reads at once for the copy. */
export const IN_FLIGHT = 2;
const NAME = /^[\w. -]+$/;
const LIST = ".press-from.json";   // next to the copy, never inside the Press folder: { okAt, files: { "<rel>": "<size>:<mtimeMs>" } }

/** dir -> { at, okAt, why, flight } */
const state = new Map();
/** Tests: forget every refresh. */
export function forgetPressFrom() { state.clear(); }

/**
 * Bring a paired machine's Press up to date in this Studio's copy, then say how it stands: { okAt (ms or null), why (null, "unreachable",
 * "cut") }. A press with no `from` is this machine's own: nothing to do, null.
 * @param {{ dir?: string, from?: { machine: string, root: string, rel: string, copy: string } }} press
 * @param {any} daemon home Core's GET ({status, body})
 * @param {{ now?: () => number, wait?: number, machines?: any }} [o]
 */
export async function refreshPressFrom(press, daemon, { now = Date.now, wait = WAIT_MS } = {}) {
  if (!press?.from || !press.dir) return null;
  let s = state.get(press.dir);
  if (!s) { s = { at: 0, okAt: listOf(press).okAt, why: null, flight: null }; state.set(press.dir, s); }
  if (!s.flight && now() - s.at >= REFRESH_MS) {
    if (daemon) setMachineReads(daemon);
    const run = s;
    s.at = now();
    // Out of reach only when the machine is: a read that said so, or hostfs's own note (a machine out of reach can still list from hostfs's
    // kept answers for a while). A file that can't come as text is that file's matter, never the machine's.
    const down = () => machinesUnread().some((m) => m.machine === press.from?.machine);
    s.flight = bring(press, now).then((r) => {
      if (r.down || down()) run.why = "unreachable";
      else { run.okAt = r.okAt ?? run.okAt; run.why = r.cut ? "cut" : null; }
    }, () => { run.why = down() ? "unreachable" : null; }).finally(() => { run.flight = null; });
  }
  if (s.flight) {
    let t; await Promise.race([s.flight, new Promise((r) => { t = setTimeout(r, wait); })]); clearTimeout(t);
  }
  return { okAt: s.okAt, why: s.why };
}

/** The copy's list: when it was last brought whole (okAt), and each file's size and time as the machine gave them.
 *  @param {any} press @returns {{ okAt: number | null, files: Record<string, string> }} */
function listOf(press) {
  try {
    const l = JSON.parse(fs.readFileSync(nodePath.join(press.from.copy, LIST), "utf8"));
    return { okAt: Number.isFinite(l?.okAt) ? l.okAt : null, files: l?.files && typeof l.files === "object" ? l.files : {} };
  } catch { return { okAt: null, files: {} }; }
}

/** Walk the machine's Press folder, fetch what changed, and drop what it no longer has.
 *  -> { down (the machine was out of reach), cut, okAt (set when this read was whole) } @param {any} press @param {() => number} clock */
async function bring(press, clock) {
  const base = machineBase(press.from.machine, press.from.root);
  if (!base) return { down: false, cut: false, okAt: null };
  const remote = `${base}/${press.from.rel}`;
  const listed = listOf(press), had = listed.files;
  /** @type {Record<string, string>} */
  const now = {};
  let count = 0, cut = false, down = false;
  const isDown = (/** @type {any} */ e) => { if (e?.down) { down = true; return true; } return false; };
  /** @param {string} rel @param {number} depth */
  const walk = async (rel, depth) => {
    let ents;
    // A folder that isn't there (the machine answered: no such folder) is empty; out of reach, the read stops here.
    try { ents = await hostfs.readdir(rel ? `${remote}/${rel}` : remote, { withFileTypes: true }); }
    catch (e) { if (isDown(e)) { for (const r of Object.keys(had)) if (!rel || r.startsWith(`${rel}/`)) now[r] ??= had[r]; } return; }
    const files = [], dirs = [];
    for (const e of ents) {
      if (!NAME.test(e.name) || e.name.startsWith(".")) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (depth < MAX_DEPTH) dirs.push(r); else cut = true; }
      else if (e.isFile()) { if (++count > MAX_FILES) cut = true; else files.push(r); }
    }
    // A background copy, a few files at a time: hostfs gives each machine a few reads at once, shared with Work's reads of that machine,
    // so the Press never takes more than IN_FLIGHT of them (a first copy of hundreds of files would otherwise hold Work up for minutes).
    for (let i = 0; i < files.length; i += IN_FLIGHT) await Promise.all(files.slice(i, i + IN_FLIGHT).map(async (r) => {
      // A file that can't come as text (binary, too large) or went between the list and the read is left out; out of reach, the copy's
      // version stays.
      let st; try { st = await hostfs.stat(`${remote}/${r}`); } catch (e) { if (isDown(e) && had[r]) now[r] = had[r]; return; }
      const sig = `${st.size}:${st.mtimeMs}`;
      const local = nodePath.join(press.dir, ...r.split("/"));
      if (had[r] === sig && fs.existsSync(local)) { now[r] = sig; return; }
      let text; try { text = await hostfs.readFile(`${remote}/${r}`, "utf8"); } catch (e) { if (isDown(e) && had[r]) now[r] = had[r]; return; }
      put(press.from.copy, local, text, st.mtimeMs);
      now[r] = sig;
    }));
    for (const d of dirs) await walk(d, depth + 1);
  };
  await walk("", 0);
  const whole = !down && !cut;
  // What the machine no longer has goes, with any folder that leaves empty, only after a whole read (a folder that didn't list isn't
  // taken as emptied).
  if (whole) for (const r of Object.keys(had)) if (!(r in now)) {
    const file = nodePath.join(press.dir, ...r.split("/"));
    try { fs.rmSync(file, { force: true }); } catch { /* gone */ }
    for (let d = nodePath.dirname(file); d.startsWith(press.dir + nodePath.sep); d = nodePath.dirname(d)) { try { fs.rmdirSync(d); } catch { break; } }
  }
  const okAt = whole ? clock() : null;
  const keep = { okAt: okAt ?? listed.okAt, files: whole ? now : { ...had, ...now } };
  fs.mkdirSync(press.from.copy, { recursive: true, mode: 0o700 });
  const listFile = nodePath.join(press.from.copy, LIST), tmp = `${listFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(keep), { mode: 0o600 }); fs.renameSync(tmp, listFile);
  return { down, cut, okAt: okAt ?? (cut && !down ? clock() : null) };
}

let seq = 0;
/** Write one file of the copy whole (a reader never sees half a file), with the machine's time. Its draft is written beside the copy,
 *  never in the Press folder, so a reader never lists it. @param {string} copy @param {string} file @param {string} text @param {number} mtimeMs */
function put(copy, file, text, mtimeMs) {
  fs.mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 });
  // A link where a file goes (never written by this, but the copy's folder is on disk) is replaced, never followed.
  try { if (fs.lstatSync(file).isSymbolicLink()) fs.rmSync(file, { force: true }); } catch { /* not there */ }
  const tmp = nodePath.join(copy, `.draft-${process.pid}-${++seq}`);
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  if (mtimeMs > 0) { const t = new Date(mtimeMs); try { fs.utimesSync(tmp, t, t); } catch { /* the time stays now */ } }
  fs.renameSync(tmp, file);
}

/** The machine's name as the Agents tree shows it, for Home's line. @param {any} daemon @param {string} machine */
export async function machineNameOf(daemon, machine, machines = machinesDefault) {
  try { const r = await machines.machines(daemon); return r?.machines?.find((/** @type {any} */ m) => m?.id === machine)?.name ?? machine; } catch { return machine; }
}
