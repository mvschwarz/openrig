// "What this agent knows": a seat's own knowledge, LEARNED.md and
// RECAP.md, which the seat keeps when its agent is replaced. ONE adapter: Core's own read of a seat's two files,
// GET /api/context-packs/seat-knowledge?rig=&seat=, the same resolver `rig context trace` uses, without spawning the CLI. A Core that reads a
// seat's notes from its logical id's folder (seats/advisor.lead/ for advisor-lead) when the seat's own has neither file says so in the
// answer's logicalIdFolder; without that field the seat's own folder is the one listed, as before.
// It answers only where Core runs on this machine (a loopback daemon); anywhere else it says the knowledge isn't available here.
import fs from "node:fs";
import path from "node:path";

export const KNOW_FILES = ["RECAP.md", "LEARNED.md"];
const TEXT_MAX = 256 * 1024, KEEP_MS = 30_000, KEEP_MAX = 200;
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const kept = new Map();   // `${rig}\n${seat}` -> { at, answer }
export function _resetSeatKnow() { kept.clear(); seatDirs.clear(); viaLogical.clear(); }

/** The machine Core runs on, by the name this host reaches it at ("kept on <machine name>"). */
export function daemonMachine(daemonUrl) { try { return new URL(String(daemonUrl)).hostname.replace(/^\[|\]$/g, "") || null; } catch { return null; } }
/** Is this host's Core on this machine? (the only place a topology folder read means this agent's seat) */
export function localDaemon(daemonUrl) {
  try { const h = new URL(String(daemonUrl)).hostname; return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]"; } catch { return false; }
}

/** The seat folder for a roster agent: <pod>-<member> from its logical id (pod.member), in the rig its session names. */
export function seatOf(agent) {
  const rig = String(agent?.seat ?? agent?.id ?? "").split("@")[1] ?? "";
  const [pod, member] = String(agent?.logicalId ?? "").split(".");
  const seat = pod && member ? `${pod}-${member}` : "";
  return SAFE.test(rig) && SAFE.test(seat) ? { rig, seat } : null;
}

/** Core's read of a seat's two files, one request per open, answered in the trace's shape (the seat level per file name): resolves
 *  { name, levels, logicalId } or rejects. path is where Core actually read the file (resolvedPath: the logical id's folder
 *  when OpenRig's own has neither file), so the folder Studio lists is the one the notes are in; logicalId names that folder when it was used.
 *  @param {(p: string) => Promise<any>} get the daemon read ({ status, body }) */
export function coreSeatRead(get) {
  /** @type {Map<string, Promise<any>>} */
  const reads = new Map();
  return async (/** @type {{ rig: string, seat: string, name: string }} */ { rig, seat, name }) => {
    const k = `${rig}\n${seat}`;
    if (!reads.has(k)) reads.set(k, Promise.resolve(get(`/api/context-packs/seat-knowledge?${new URLSearchParams({ rig, seat })}`)));
    const r = await reads.get(k);
    if (r?.status !== 200 || !Array.isArray(r.body?.files)) throw Object.assign(new Error(`seat-knowledge answered ${r?.status ?? "nothing"}`), { code: "CORE_READ", status: r?.status ?? null });
    const f = r.body.files.find((/** @type {any} */ x) => x?.name === name);
    const lf = r.body.logicalIdFolder, used = lf?.used === true && typeof lf.logicalId === "string" && lf.logicalId ? lf.logicalId.slice(0, 120) : null;
    // OpenRig's own folder has files AND the logical id's folder does too: a Core that names that folder (hasFiles, no content) lets the page
    // say that notes are there too, so they don't vanish from What it knows without a hint.
    const also = !used && lf?.used === false && lf?.hasFiles === true && typeof lf.logicalId === "string" && lf.logicalId ? lf.logicalId.slice(0, 120) : null;
    return { name, logicalId: used, alsoIn: also, folder: used && typeof lf.path === "string" ? lf.path : null,
      levels: f ? [{ ...f, altitude: "seat", path: typeof f.resolvedPath === "string" ? f.resolvedPath : f.path }] : [] };
  };
}

// One layout at any age. Beside the recap and lessons, the seat folder's other
// files: Handovers (restore maps and notes, and earlier recaps) and Notes (everything else it keeps). Listed from the seat's own folder,
// which Core's trace names (never a path Studio guesses), read-only, no symlinks, bounded.
const LIST_MAX = 300, DEPTH_DIRS = 1, FILE_MAX = 1024 * 1024;
// Notes are prose only (.md, .txt), and nothing whose name reads like a credential, so a credentials.json, token.txt or
// secrets.yaml in a seat folder never shows to a viewer. The folder is outside Files' configured roots.
const NOTE_EXT = /\.(md|txt)$/i;
const SECRETISH = /credential|secret|token|passw|api[-_]?key|private[-_]?key|\.pem$|\.key$/i;
/** At most max bytes of a regular file, as text, without reading the rest (files used to be read whole before the cut). */
function readBounded(f, max) {
  const fd = fs.openSync(f, "r");
  try { const buf = Buffer.alloc(max + 1), n = fs.readSync(fd, buf, 0, max + 1, 0);
    return { text: buf.subarray(0, Math.min(n, max)).toString("utf8"), truncated: n > max }; } finally { fs.closeSync(fd); }
}
export const isHandover = (rel) => /^RESTORE-MAP-[^/]*\.md$/i.test(rel) || /^RESTORED-[^/]*\.md$/i.test(rel) || /^recap-superseded\//.test(rel);
/** The seat folder's files other than RECAP.md and LEARNED.md, one level of subfolders deep: [{ name, at, bytes }], newest first. */
export function listSeat(dir) {
  const out = [];
  const walk = (rel, depth) => {
    let ents = []; try { ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= LIST_MAX * 2 || e.name.startsWith(".")) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (SECRETISH.test(e.name)) continue;
      if (e.isDirectory()) { if (depth < DEPTH_DIRS) walk(r, depth + 1); continue; }
      if (!e.isFile() || !NOTE_EXT.test(e.name) || (!rel && KNOW_FILES.includes(e.name))) continue;
      let st; try { st = fs.statSync(path.join(dir, r)); } catch { continue; }
      out.push({ name: r, at: st.mtime.toISOString(), bytes: st.size });
    }
  };
  walk("", 0);
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}
// Managed compaction writes a seat's restore maps into its LAUNCH folder, not its seat folder:
// <cwd>/.openrig/compaction/preparation/<session>/<attempt>/RESTORE-MAP.md, with RESTORED-<time>.md beside it after the restore. They're
// Handovers too, listed as launch/<attempt>/<file>: only those two names, regular files, no symlinks, one level of attempts, bounded.
const LAUNCH_FILE = /^(RESTORE-MAP\.md|RESTORED-[A-Za-z0-9._-]{1,80}\.md)$/;
export function launchBase(cwd, session) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || !/^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/.test(String(session ?? ""))) return null;
  return path.join(cwd, ".openrig", "compaction", "preparation", session);
}
export function listLaunch(base) {
  const out = [];
  if (!base) return out;
  let attempts = []; try { attempts = fs.readdirSync(base, { withFileTypes: true }); } catch { return out; }
  for (const a of attempts) {
    if (out.length >= LIST_MAX || !a.isDirectory() || a.isSymbolicLink() || !/^[A-Za-z0-9._-]{1,80}$/.test(a.name)) continue;
    let files = []; try { files = fs.readdirSync(path.join(base, a.name), { withFileTypes: true }); } catch { continue; }
    for (const f of files) {
      if (!f.isFile() || f.isSymbolicLink() || !LAUNCH_FILE.test(f.name)) continue;
      let st; try { st = fs.lstatSync(path.join(base, a.name, f.name)); } catch { continue; }
      out.push({ name: `launch/${a.name}/${f.name}`, at: st.mtime.toISOString(), bytes: st.size });
    }
  }
  return out;
}
const launchBases = new Map();   // `${rig}\n${seat}` -> the seat's launch compaction folder
/** Where Files can open the seat folder, when one of this Studio's roots holds it: { root, path } or null. */
export function filesRefOf(dir, roots) {
  for (const [root, base] of Object.entries(roots ?? {})) {
    const rel = path.relative(String(base), dir);
    if (rel === "" || (rel && !rel.startsWith("..") && !path.isAbsolute(rel))) return { root, path: rel };
  }
  return null;
}
const seatDirs = new Map();   // `${rig}\n${seat}` -> the folder Core named (the one its files open from)
const viaLogical = new Set();   // seats Core named another folder for (read from it, or notes there too): asked again each open, never read from disk alone
/** One file of the seat's folder, by a name its listing gave; the text, bounded. */
export function seatFile(agent, name) {
  const s = seatOf(agent), dir = s ? seatDirs.get(`${s.rig}\n${s.seat}`) : null;
  if (!s || (!dir && !launchBases.has(`${s.rig}\n${s.seat}`))) return { ok: false, why: "Open What it knows first." };
  const rel = String(name ?? "");
  if (rel.startsWith("launch/")) {
    const base = launchBases.get(`${s.rig}\n${s.seat}`);
    if (!base || rel.includes("..") || !listLaunch(base).some((f) => f.name === rel)) return { ok: false, why: "That file isn't in this seat's folder." };
    try {
      const f = path.join(base, rel.slice("launch/".length)), st = fs.lstatSync(f);
      if (!st.isFile() || !fs.realpathSync(f).startsWith(fs.realpathSync(base) + path.sep)) return { ok: false, why: "That file isn't in this seat's folder." };
      const { text, truncated } = readBounded(f, FILE_MAX);
      return { ok: true, name: rel, at: st.mtime.toISOString(), text, truncated };
    } catch { return { ok: false, why: "That file couldn't be read just now." }; }
  }
  if (!rel || rel.includes("..") || path.isAbsolute(rel) || !(KNOW_FILES.includes(rel) || listSeat(dir).some((f) => f.name === rel))) return { ok: false, why: "That file isn't in this seat's folder." };
  try {
    const f = path.join(dir, rel), st = fs.lstatSync(f);
    if (!st.isFile()) return { ok: false, why: "That file isn't in this seat's folder." };
    const { text, truncated } = readBounded(f, FILE_MAX);
    return { ok: true, name: rel, at: st.mtime.toISOString(), text, truncated };
  } catch { return { ok: false, why: "That file couldn't be read just now." }; }
}

/** What a seat knows: { ok: true, files: [{ name, text, truncated }], notes, handovers, filesRef } (files only when present), or { ok: false, why }. */
export async function seatKnowledge(agent, { daemon, get = null, trace = get ? coreSeatRead(get) : null, now = Date.now, roots = null, cwd = null } = {}) {
  if (!localDaemon(daemon)) { const m = daemonMachine(daemon); return { ok: false, why: `What this agent knows is kept on ${m ?? "the machine it runs on"}, and can be read only from that machine.` }; }
  const s = seatOf(agent);
  if (!s) return { ok: false, why: "This agent has no seat folder OpenRig can name." };
  const key = `${s.rig}\n${s.seat}`, hit = kept.get(key);
  const launch = launchBase(cwd, agent?.seat ?? agent?.id);
  if (launch) launchBases.set(key, launch);
  // Keep Studio light (measured: two CLI spawns per open, ~500 ms of host CPU, and the 30 s cache missed at one open every 29 s). Core's
  // trace names the seat's folder ONCE per seat; after that each open reads the folder straight from this disk (two small files and a
  // bounded listing: milliseconds, no spawn, no daemon), so any edit or new file shows at once. A fingerprint of
  // only RECAP, LEARNED and the top folder kept the Notes and Handovers lists forever, missing a new handover in recap-superseded/ and an
  // edited note's date and size. A folder Core named that isn't on this disk keeps the trace's text for 30 s.
  const known = seatDirs.get(key);
  if (known && isDir(known) && !viaLogical.has(key)) return answerFrom(s, known, readKnow(known), roots, launch);
  if (hit && now() - hit.at < KEEP_MS) return hit.answer;
  let answer;
  if (typeof trace !== "function") return { ok: false, why: "What this agent knows couldn't be read just now." };
  try {
    const files = [];
    let dir = null, foundUnder = null, alsoIn = null;
    for (const name of KNOW_FILES) {
      const t = await trace({ ...s, name });
      foundUnder ??= typeof t?.logicalId === "string" && t.logicalId ? t.logicalId : null;
      alsoIn ??= typeof t?.alsoIn === "string" && t.alsoIn ? t.alsoIn : null;
      // The folder Core read from wins over a path an absent file names (OpenRig's own, perhaps an empty folder on this disk).
      if (foundUnder && typeof t?.folder === "string" && path.isAbsolute(t.folder)) dir = t.folder;
      // Only the seat's own level: the rig's and the instance's files are everyone's, not this seat's.
      const lv = Array.isArray(t?.levels) ? t.levels.find((x) => x?.altitude === "seat") : null;
      if (lv && typeof lv.path === "string" && path.isAbsolute(lv.path)) dir ??= path.dirname(lv.path);
      // The folder is on this disk: read both files from it (one read, not two). A folder Core read only because OpenRig's own was empty
      // (its logical id's) isn't kept for later opens: Core is asked again, so the seat's own folder wins the moment it has a file.
      if (dir && isDir(dir)) {
        if (foundUnder || alsoIn) viaLogical.add(key); else viaLogical.delete(key);
        answer = { ...answerFrom(s, dir, readKnow(dir), roots, launch), ...(foundUnder ? { foundUnder } : {}), ...(alsoIn ? { alsoIn } : {}) };
        break;
      }
      if (!lv || lv.source === "absent" || typeof lv.content !== "string") continue;
      files.push({ name, text: lv.content.slice(0, TEXT_MAX), truncated: lv.content.length > TEXT_MAX });
    }
    answer ??= { ...answerFrom(s, dir, files, roots, launch), ...(foundUnder ? { foundUnder } : {}), ...(alsoIn ? { alsoIn } : {}) };
    if (!foundUnder && !alsoIn && answer.ok && dir && isDir(dir)) return answer;   // the folder is kept: later opens read it from disk
  } catch (e) {
    // Log the real reason; the page says only that it couldn't be read now.
    console.error("what it knows: Core's read failed", JSON.stringify({ rig: s.rig, seat: s.seat, code: e?.code ?? null, status: e?.status ?? null, message: String(e?.message ?? e).slice(0, 200) }));
    answer = { ok: false, why: "What this agent knows couldn't be read just now." };
  }
  return keep(key, { at: now(), answer });
}
function keep(key, entry) {
  if (kept.size >= KEEP_MAX && !kept.has(key)) kept.delete(kept.keys().next().value);
  kept.set(key, entry);
  return entry.answer;
}
const isDir = (d) => { try { return fs.lstatSync(d).isDirectory(); } catch { return false; } };
/** RECAP.md and LEARNED.md straight from the seat's folder: regular files only (no symlinks), bounded. */
function readKnow(dir) {
  const files = [];
  for (const name of KNOW_FILES) {
    try {
      const f = path.join(dir, name), st = fs.lstatSync(f);
      if (!st.isFile()) continue;
      const { text, truncated } = readBounded(f, TEXT_MAX);
      files.push({ name, text, truncated });
    } catch { /* absent: left out */ }
  }
  return files;
}
function answerFrom(s, dir, files, roots, launch = null) {
  let notes = [], handovers = [];
  if (dir) {
    seatDirs.set(`${s.rig}\n${s.seat}`, dir);
    const all = listSeat(dir);
    handovers = all.filter((f) => isHandover(f.name));
    notes = all.filter((f) => !isHandover(f.name)).slice(0, LIST_MAX);
  }
  // The launch folder's restore maps beside the seat folder's handovers, newest first (the seat folder's listing is newest first too).
  handovers = [...handovers, ...listLaunch(launch)].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, LIST_MAX);
  return { ok: true, seat: s.seat, rig: s.rig, files, notes, handovers, filesRef: dir ? filesRefOf(dir, roots) : null };
}
