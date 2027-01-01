// @ts-check
// The owner's time zone when studio-ui.json names none. A Studio on a server (whose clock is often UTC) filed and labelled its Press by the
// machine's clock, so an evening post landed under tomorrow. A person's browser knows their zone: the page reports it once
// (web/shell/owner-zone.mjs), and this Studio keeps the first one it gets in its own data folder, the owner record (store.mjs FILES.owner).
// The config's owner.timeZone always wins, and Studio never rewrites its config. zoneOf below is the one rule for the owner's zone
// (press-read.mjs passes it on to the Press's readers); recordedZone is the one reader of the record.
import { readRecord } from "./store.mjs";

/** Names a browser gives for bare UTC (not zones that only sit at +0, like Europe/London). */
const UTC_NAME = /^(Etc\/)?(UTC|UCT|GMT|Universal|Zulu|Greenwich)([+-]?0)?$/i;
const NOT_A_ZONE = "That isn't a time zone this machine knows.";

/** z when it's an IANA zone name this machine knows ("America/Los_Angeles"), else null. @param {unknown} z @returns {string | null} */
export function validZone(z) {
  if (typeof z !== "string" || !z || z.length > 64) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: z }); return z; } catch { return null; }
}

/**
 * The owner's time zone, an IANA name: studio-ui.json's owner.timeZone when it names one, else the zone a person's browser reported once
 * (the owner record), else null; then the day is this machine's local time. The digests skill reads the same two places in the same
 * order, so its day folders and Home's Today agree. @param {any} cfg @returns {string | null}
 */
export function zoneOf(cfg) {
  return validZone(cfg?.owner?.timeZone) ?? recordedZone(cfg);
}

/** The zone a browser reported for this Studio (the owner record), or null: none recorded, no data folder, or a record that can't be read.
 *  @param {any} cfg @returns {string | null} */
export function recordedZone(cfg) {
  if (!cfg?.dataDir) return null;
  const r = readRecord(cfg.dataDir, "owner");
  return r.ok ? validZone(/** @type {any} */ (r.data)?.timeZone) : null;
}

/**
 * Record the owner's zone as a person's browser reports it, once: only when studio-ui.json names none and none is recorded yet (the first
 * write wins). Returns { ok, recorded, timeZone } (timeZone: the zone in force after) or { ok: false, why }.
 * @param {any} cfg @param {{ update: (kind: string, fn: (d: any) => any) => Promise<any> }} store @param {unknown} zone @param {number} [now]
 * @returns {Promise<{ ok: true, recorded: boolean, timeZone: string | null } | { ok: false, why: string }>}
 */
export async function recordOwnerZone(cfg, store, zone, now = Date.now()) {
  const z = validZone(zone);
  if (!z) return { ok: false, why: NOT_A_ZONE };
  const set = validZone(cfg?.owner?.timeZone);
  if (set) return { ok: true, recorded: false, timeZone: set };
  // A browser that reports bare UTC is usually a server's or a test browser's, not the owner's: recording it would keep the machine's
  // clock and block the owner's real zone for good (the first write wins). Zones that only sit at +0, like Europe/London, are kept.
  if (UTC_NAME.test(z)) return { ok: true, recorded: false, timeZone: recordedZone(cfg) };
  const r = await store.update("owner", (/** @type {any} */ d) => {
    const had = validZone(d?.timeZone);
    return had ? { data: null, result: had } : { data: { ...d, timeZone: z, recordedAt: new Date(now).toISOString(), recordedFrom: "browser" }, result: null };
  });
  if (!r?.ok) return { ok: false, why: String(r?.why ?? "The time zone couldn't be kept just now.") };
  return r.result ? { ok: true, recorded: false, timeZone: r.result } : { ok: true, recorded: true, timeZone: z };
}

/**
 * The info route's part: the owner's zone (the config's, else the recorded one) as teamZone; none yet and a data folder to keep one in,
 * ownerZoneKnown: false, so the page reports its browser's zone once. @param {any} cfg
 */
export function ownerZoneInfo(cfg) {
  const zone = zoneOf(cfg);
  return zone ? { teamZone: zone } : cfg?.dataDir ? { ownerZoneKnown: false } : {};
}

/**
 * POST /api/studio/owner-zone: the body's { timeZone }, recorded once (recordOwnerZone). Any admitted person may report it, since the
 * Studio is shared. 200 with what's in force, 400 for a zone this machine doesn't know, 409 when it couldn't be kept.
 * @param {any} cfg @param {any} store @param {string} text the request body
 * @returns {Promise<{ status: number, body: any }>}
 */
export async function ownerZoneRoute(cfg, store, text) {
  let b; try { b = JSON.parse(text || "{}"); } catch { return { status: 400, body: { ok: false, why: NOT_A_ZONE } }; }
  const r = await recordOwnerZone(cfg, store, b?.timeZone);
  return { status: r.ok ? 200 : validZone(b?.timeZone) ? 409 : 400, body: r };
}
