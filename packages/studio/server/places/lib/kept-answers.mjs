// Work's last good answers, kept on disk so a Studio that just started (every update restarts it) draws the last good Work at once and
// refreshes behind it, as it already does for an answer kept in memory (work.mjs servedMissions, served=1 then join=1). With projects on
// paired machines, the first Work after a restart otherwise waits for a cold projects scan and a cold read of each project, often
// most of a minute each, with nothing drawn.
//
// Only a convenience: a missing, unreadable or foreign file is no answer (the read goes on as before), and nothing here is authoritative
// (the next read replaces it). One file, work-kept.json, beside the Studio's own records (data/studio-ui); written only by the Studio that
// holds those records' writer lock (store.mjs; checked strictly when the write happens), atomically (temp file, then rename), a few
// seconds after a change, merged with what's on disk (another Studio may have written since this one read it: the newer answer of each
// wins, and an answer removed here stays removed unless another Studio wrote a newer one since), and size-capped: the oldest answers go first, and one answer too large isn't kept.
import fs from "node:fs";
import path from "node:path";
import { storeFor } from "./context.mjs";

export const KEPT_FILE = "work-kept.json";
const SCHEMA = "openrig.studio-work-kept.v1";
export const KEPT_MAX_BYTES = 8 * 1024 * 1024, KEPT_ONE_MAX_BYTES = 2 * 1024 * 1024;
export let KEPT_WRITE_MS = 3_000;
/** Tests: a shorter wait before a write. @param {number} ms */
export const setKeptWrite = (ms) => { KEPT_WRITE_MS = ms; };
const all = new Map();   // file -> { data: { schema, projects: {}, missions: {} }, timer, removed: Map<kind + "\0" + key, at of the answer removed> }

/** The keep for this Studio's data folder (the folder its records use), or one that keeps nothing when it has none.
 *  writable(strict): whether this Studio holds the records' writer lock; strict (when a write happens) checks the lock itself now.
 *  @param {any} cfg @param {{ writable?: (strict?: boolean) => boolean }} [o] */
export function keptAnswers(cfg, { writable } = {}) {
  const dir = cfg?.dataDir ?? (cfg?.studioDir ? path.join(cfg.studioDir, "data", "studio-ui") : null);
  if (!dir) return { get: () => null, put: () => {} };
  const file = path.join(String(dir), KEPT_FILE);
  const canWrite = writable ?? ((strict = false) => { try { const s = storeFor(cfg); return (strict ? s.writableNow : s.writable) === true; } catch { return false; } });
  if (!all.has(file)) all.set(file, { data: load(file), timer: null, removed: new Map() });
  const e = /** @type {{ data: any, timer: any, removed: Map<string, number> }} */ (all.get(file));
  const later = () => {
    if (e.timer) return;
    // A removal is forgotten only once a write has carried it to disk; a write that failed keeps it for the next write (no retry here).
    e.timer = setTimeout(() => { e.timer = null; if (canWrite(true) && save(file, e.data, e.removed)) e.removed.clear(); }, KEPT_WRITE_MS);
    e.timer.unref?.();
  };
  return {
    /** @param {"projects" | "missions"} kind @param {string} key @returns {{ at: number, value: any } | null} */
    get(kind, key) { const v = e.data[kind]?.[key]; return v && typeof v.at === "number" && v.value && typeof v.value === "object" ? v : null; },
    /** @param {"projects" | "missions"} kind @param {string} key @param {any} value @param {number} at */
    put(kind, key, value, at) {
      if (!canWrite()) return;   // a Studio that can't write keeps nothing here (its answers stay in memory as before, bounded there)
      let size = 0; try { size = Buffer.byteLength(JSON.stringify(value)); } catch { return; }
      // Too large to keep: an older copy goes too, on disk as well (else a restart would bring it back), even one only another writer put
      // there after this one read the file. A newer one another Studio writes later is its answer, not this one's, and stays.
      if (size > KEPT_ONE_MAX_BYTES) { delete e.data[kind][key]; e.removed.set(`${kind}\0${key}`, at); later(); return; }
      delete e.data[kind][key]; e.data[kind][key] = { at, value };   // re-added last: the newest is kept longest
      e.removed.delete(`${kind}\0${key}`);
      later();
    },
  };
}
/** @param {string} file */
function load(file) {
  const empty = { schema: SCHEMA, projects: {}, missions: {} };
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!j || j.schema !== SCHEMA || typeof j.projects !== "object" || typeof j.missions !== "object" || !j.projects || !j.missions) return empty;
    return { schema: SCHEMA, projects: j.projects, missions: j.missions };
  } catch { return empty; }
}
/** Merged with the file as it is now (the newer of each answer; one removed here stays removed unless the file's is newer than the answer
 *  that removed it), then under the cap (the oldest answers
 *  of either kind go first), then a temp file and a rename, so a reader never sees half a file. Whether the rename happened.
 *  @param {string} file @param {any} data @param {Map<string, number>} removed @returns {boolean} */
function save(file, data, removed = new Map()) {
  let tmp = null;
  try {
    const disk = load(file);
    for (const k of ["projects", "missions"]) for (const [key, v] of Object.entries(disk[k])) {
      if (typeof (/** @type {any} */ (v))?.at !== "number") continue;
      const gone = removed.get(`${k}\0${key}`);
      if (gone !== undefined && /** @type {any} */ (v).at <= gone) continue;
      const mine = data[k][key];
      if (!mine || mine.at < /** @type {any} */ (v).at) data[k][key] = v;
    }
    let text = JSON.stringify(data);
    if (Buffer.byteLength(text) > KEPT_MAX_BYTES) {
      const order = ["projects", "missions"].flatMap((k) => Object.entries(data[k]).map(([key, v]) => ({ k, key, at: /** @type {any} */ (v).at }))).sort((a, b) => a.at - b.at);
      while (order.length && Buffer.byteLength(text) > KEPT_MAX_BYTES) { const o = /** @type {any} */ (order.shift()); delete data[o.k][o.key]; text = JSON.stringify(data); }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, file); tmp = null;
    return true;
  } catch { return false; /* a keep that can't be written is only a slower next start */ }
  finally { if (tmp) try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ } }
}
/** Tests: forget what's loaded (the file stays), and any pending write. */
export const _forgetKept = () => { for (const e of all.values()) if (e.timer) clearTimeout(e.timer); all.clear(); };
