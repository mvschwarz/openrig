// A location's live CPU, memory and storage (/api/places/resources/*), for the location page's metric tiles.
//
// The source is Core's GET /api/ps/resources: cpu { busyPercent, from, to, unavailable }, cpuCount, memory { totalBytes,
// freeBytes, note, unavailable }, storage [{ holds, paths, totalBytes, availableBytes, unavailable, detail? }]. Another machine's comes
// through Core's read-through (?host=<id>), for a machine home's registry lists (machines.mjs; never a raw id from the page). An older
// Core answers without the three, and the page says so.
//
// Only numbers and the reason words leave this server: no paths, no note text, no error detail (they name folders on the machine).
// A value the machine couldn't measure stays null with its reason; Studio never turns one into 0.
//   GET /       this machine            { ok: true, resources }   resources: see resourcesOf
//   GET /<id>   another machine         { ok: true, resources } | { ok: false, why }
import machinesDefault from "./machines.mjs";

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CPU_WHY = new Set(["first-sample-pending", "no-cpu-counters", "stale"]);
const STORAGE_WHY = new Set(["in-memory-database", "statfs-failed"]);
const HOLDS = new Set(["openrig-home", "database"]);
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const bytes = (/** @type {unknown} */ n) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null);
const iso = (/** @type {unknown} */ s) => (typeof s === "string" && ISO.test(s) ? s : null);

/**
 * Core's answer, as Studio may show it. reported: false when the daemon has none of the three (an older OpenRig on that machine).
 * mac: Core's memory note names macOS (free pages only there), for the line under the figure.
 * @param {any} body
 * @returns {{ reported: false } | { reported: true, cpuCount: number | null,
 *   cpu: { percent: number | null, to: string | null, why: string | null } | null,
 *   memory: { totalBytes: number | null, freeBytes: number | null, mac: boolean, why: string | null } | null,
 *   storage: { holds: string[], totalBytes: number | null, availableBytes: number | null, why: string | null }[] }}
 */
export function resourcesOf(body) {
  const b = body && typeof body === "object" ? body : {};
  const has = (/** @type {string} */ k) => b[k] !== undefined && b[k] !== null;
  if (!has("cpu") && !has("memory") && !has("storage")) return { reported: false };
  const c = b.cpu && typeof b.cpu === "object" ? b.cpu : null, m = b.memory && typeof b.memory === "object" ? b.memory : null;
  const pct = typeof c?.busyPercent === "number" && Number.isFinite(c.busyPercent) ? Math.min(100, Math.max(0, c.busyPercent)) : null;
  const n = b.cpuCount;
  return {
    reported: true,
    cpuCount: Number.isInteger(n) && n > 0 && n < 100000 ? n : null,
    cpu: c ? { percent: pct, to: iso(c.to), why: CPU_WHY.has(c.unavailable) ? c.unavailable : pct === null ? "no-cpu-counters" : null } : null,
    memory: m ? { totalBytes: bytes(m.totalBytes), freeBytes: bytes(m.freeBytes), mac: /macOS/.test(String(m.note ?? "")),
      why: m.unavailable === "not-reported" || bytes(m.totalBytes) === null || bytes(m.freeBytes) === null ? "not-reported" : null } : null,
    storage: (Array.isArray(b.storage) ? b.storage : []).slice(0, 8).filter((s) => s && typeof s === "object").map((s) => ({
      holds: (Array.isArray(s.holds) ? s.holds : []).filter((h) => HOLDS.has(h)),
      totalBytes: bytes(s.totalBytes), availableBytes: bytes(s.availableBytes),
      why: STORAGE_WHY.has(s.unavailable) ? s.unavailable : bytes(s.totalBytes) === null || bytes(s.availableBytes) === null ? "statfs-failed" : null })),
  };
}

const WHY = Object.freeze({ machine: "That machine isn't one this Studio can read.", unread: "That machine didn't answer just now." });

export function createResources({ machines = machinesDefault } = {}) {
  return async function handle(req, res, { path: p, daemon, json }) {
    const m = /^\/([^/]{0,64})$/.exec(String(p ?? ""));
    if (!m) return false;
    if (req.method !== "GET") return json(405, { ok: false, why: "Read only." }), true;
    const get = (/** @type {string} */ x) => daemon.get(x);
    let q = "";
    if (m[1]) {
      // Another machine: one home's registry lists now, never the page's word for it.
      if (!HOST_ID.test(m[1])) return json(404, { ok: false, why: WHY.machine }), true;
      const list = await machines.machines(get).catch(() => ({ machines: [] }));
      const mach = (list.machines ?? []).find((x) => x.id === m[1]);
      if (!mach) return json(404, { ok: false, why: WHY.machine }), true;
      q = `?host=${encodeURIComponent(mach.id)}`;
    }
    const r = await get(`/api/ps/resources${q}`).catch(() => null);
    if (!r || r.status !== 200) return json(200, { ok: false, why: WHY.unread }), true;
    return json(200, { ok: true, resources: resourcesOf(r.body) }), true;
  };
}
export default createResources();
