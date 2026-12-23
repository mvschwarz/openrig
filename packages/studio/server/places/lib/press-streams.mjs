// The workstreams a Press is organised by, wherever that Press is read (press.mjs pressDir is the one rule for where it is).
// The Studio whose Press is on its own disk keeps the workstreams in its store (the one registry; lib/workstreams.mjs has its shape) and
// writes a copy of them into the Press folder, press/workstreams.json, whenever they change and when it starts. A Studio showing a paired
// machine's Press (press-from.mjs brings that folder over, read only) reads the workstreams from that copy, so both show the same ones.
// That Studio never changes them: they're kept on the other machine, and its routes say so. Press readers list only day folders, so the
// copy is never taken for a piece.
//
// THE COPY (openrig.press-workstreams.v1): { schema, streams: [...], retiredCodes: [...] }, the registry's streams as they are.
import fs from "node:fs";
import path from "node:path";
import { pressDir } from "./press.mjs";

export const PRESS_FILE = "workstreams.json";
export const PRESS_SCHEMA = "openrig.press-workstreams.v1";

/** Where the workstreams are kept when they aren't this Studio's: the paired machine whose Press Home shows ({ machine }), else null.
 *  @param {any} cfg */
export function keptOn(cfg) {
  const p = pressDir(cfg);
  return p.from ? { machine: p.from.machine } : null;
}

/**
 * The workstreams, as the store reads a record: { ok: true, data: { streams, retiredCodes } } or { ok: false, why }. This Studio's own
 * registry when its Press is its own; the copy that came with a paired machine's Press otherwise.
 * @param {any} cfg @param {{ read: (kind: string) => any }} store @param {{ name?: string }} [o] the machine's name, for the words
 */
export function readStreams(cfg, store, { name = "" } = {}) {
  const p = pressDir(cfg);
  if (!p.from) return store.read("workstreams");
  const whose = name || p.from.machine;
  let text;
  try { text = fs.readFileSync(path.join(/** @type {string} */ (p.dir), PRESS_FILE), "utf8"); }
  catch { return { ok: false, why: `The workstreams are kept on ${whose}, with its Press, and haven't arrived here yet.` }; }
  try {
    const j = JSON.parse(text);
    if (!j || j.schema !== PRESS_SCHEMA || !Array.isArray(j.streams)) throw new Error("form");
    return { ok: true, data: { streams: j.streams.filter((/** @type {any} */ s) => s && typeof s === "object"), retiredCodes: Array.isArray(j.retiredCodes) ? j.retiredCodes.filter((/** @type {any} */ c) => typeof c === "string") : [] } };
  } catch { return { ok: false, why: `The workstreams that came with ${whose}'s Press couldn't be read.` }; }
}

/** Reasons already said in the log: each is said once per process, so a Press folder this Studio can't write to (a link, unreadable
 *  records, a write that failed) is visible without filling the log. Normal skips (another machine's Press, none set up, unchanged) aren't said. */
const told = new Set();
/** @param {{ wrote: boolean, why?: string }} r */
function tell(r) {
  const why = r.why ?? "";
  if (r.wrote || !(why === "not-a-folder" || why === "unread" || why.startsWith("failed"))) return r;
  const key = why.startsWith("failed") ? "failed" : why;
  if (!told.has(key)) { told.add(key); console.warn(`studio-ui: the workstreams' copy in this Studio's Press wasn't written (${why}); a Studio showing this Press from another machine won't see changes until it is.`); }
  return r;
}
/** Tests: forget what the log was told. */
export function _forgetTold() { told.clear(); }

/**
 * Write this Studio's workstreams into its own Press folder, for a Studio that shows this Press from another machine. Only when the Press
 * is this machine's, its folder is already there as a real folder (never a link, as the Press readers never follow one; never made here),
 * this Studio is the one saving its records, and they read. Unchanged bytes aren't written again. Never throws.
 * @param {any} cfg @param {{ read: (kind: string) => any, writable?: boolean }} store
 * @returns {{ wrote: boolean, why?: string }}
 */
export function publishStreams(cfg, store) { return tell(publishOnce(cfg, store)); }

/** @param {any} cfg @param {{ read: (kind: string) => any, writable?: boolean }} store @returns {{ wrote: boolean, why?: string }} */
function publishOnce(cfg, store) {
  try {
    const p = pressDir(cfg);
    if (p.from || !p.dir) return { wrote: false, why: p.from ? "paired" : "no-press" };
    if (store?.writable === false) return { wrote: false, why: "not-writer" };
    let st; try { st = fs.lstatSync(p.dir); } catch { return { wrote: false, why: "no-press" }; }
    if (!st.isDirectory() || st.isSymbolicLink()) return { wrote: false, why: "not-a-folder" };
    const reg = store.read("workstreams");
    if (!reg?.ok) return { wrote: false, why: "unread" };
    const streams = (Array.isArray(reg.data?.streams) ? reg.data.streams : []).filter((/** @type {any} */ s) => s && typeof s.id === "string");
    const retiredCodes = Array.isArray(reg.data?.retiredCodes) ? reg.data.retiredCodes : [];
    const text = `${JSON.stringify({ schema: PRESS_SCHEMA, streams, retiredCodes }, null, 1)}\n`;
    const file = path.join(p.dir, PRESS_FILE);
    try { if (!fs.lstatSync(file).isSymbolicLink() && fs.readFileSync(file, "utf8") === text) return { wrote: false, why: "same" }; } catch { /* not there yet */ }
    const tmp = path.join(p.dir, `.${PRESS_FILE}.${process.pid}-${Date.now()}`);
    fs.writeFileSync(tmp, text, { mode: 0o644 });
    // rename replaces a link standing where the file goes; it never writes through it.
    try { fs.renameSync(tmp, file); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ } throw e; }
    return { wrote: true };
  } catch (e) { return { wrote: false, why: `failed: ${/** @type {any} */ (e)?.code ?? /** @type {any} */ (e)?.message}` }; }
}
