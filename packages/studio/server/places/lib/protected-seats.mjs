// @ts-check
// Protected seats: a paired machine's seats that this Studio may watch and send structured work to, but never type into.
// The list has ONE home, the paired machine's entry in this Studio's own Core host registry (its protected canonical sessions). A Core
// that enforces it at its relay refuses direct input to them itself; an older Core keeps no list. This module is Studio's reading of the
// same list, so the page offers the right actions
// and Studio's own routes refuse before calling Core. Nothing here stores or edits the list.
// A seat is named by its machine (the host id in that registry) and its canonical session, so a seat of the same name on another
// machine, or on this one, is a different seat.

export const PROTECTED_CODE = "protected_target";
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEAT = /^[^\s@]{1,120}@[^\s@]{1,120}$/;

/** The longest words a Find frame carries (Core searches for at most this many characters). */
export const FIND_TEXT_MAX = 200;

/**
 * Is a terminal client frame one a watcher may send to a protected seat? Only scroll-back and Find are, both read-only and per viewer:
 * Core's `{type:"scroll", offset}`, and `{type:"find", text, index}` with words up to FIND_TEXT_MAX and a whole-number index. Keys and text
 * are input; any other type or key, and anything that isn't a well-formed frame, is refused (fail closed).
 * @param {unknown} raw the frame as received (a string, bytes such as a Node Buffer, or anything else)
 */
export function watchFrame(raw) {
  let f;
  try { f = JSON.parse(typeof raw === "string" ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : ""); } catch { return false; }
  if (!f || typeof f !== "object" || Array.isArray(f)) return false;
  const only = (/** @type {string[]} */ keys) => Object.keys(f).every((k) => keys.includes(k));
  if (f.type === "scroll") return only(["type", "offset"]) && Number.isFinite(f.offset);
  if (f.type === "find") return only(["type", "text", "index"]) && typeof f.text === "string" && f.text.length <= FIND_TEXT_MAX
    && (f.index === undefined || (Number.isInteger(f.index) && Math.abs(f.index) <= 1_000_000));
  return false;
}

/**
 * The protected seats of each paired machine, read through `read(hostId)`: Core's read-back of that machine's registry entry. It resolves
 * to an array of canonical sessions; to null when this Core has no such list (an older Core: the feature isn't there, so nothing is
 * protected and nothing is said to be); or it throws when Core couldn't answer now. Each answer is kept for `ttlMs`, so a change to the
 * list reaches an open terminal within that time. One read per machine is in flight at a time.
 * `state(hostId, seat, { stale: true })` is for the open terminal socket's every message: it answers from the last read at once and
 * refreshes in the background when that read is older than `ttlMs`, so a slow Core read (Core tests every paired machine to answer it)
 * never holds a key. It waits only with no read yet, or one older than `maxStaleMs`. Without `stale` (Talk, the terminal's info), it waits
 * for an answer no older than `ttlMs`.
 * `state(hostId, seat)` is "protected", "open" or "unknown". Unknown (a Core that keeps the list couldn't answer) is never shown as
 * protected, and never taken as permission: a caller about to send input refuses it until the list reads again. An older Core's
 * paired seats read "open", and protected seats stay unexposed there until a Core that keeps the list is installed.
 * @param {{ read: (hostId: string) => Promise<unknown>, ttlMs?: number, maxStaleMs?: number, now?: () => number }} o
 */
export function protectedSeats({ read, ttlMs = 5000, maxStaleMs = 30_000, now = Date.now }) {
  /** @type {Map<string, { at: number, seats: Set<string> | "none" | null }>} */
  const cache = new Map();
  /** @type {Map<string, Promise<Set<string> | "none" | null>>} */
  const reading = new Map();
  /** One read of a machine's list at a time; every caller in the meantime shares it. @param {string} hostId */
  function refresh(hostId) {
    let p = reading.get(hostId);
    if (p) return p;
    p = (async () => {
      /** @type {Set<string> | "none" | null} */
      let seats = null;
      try {
        const list = await read(hostId);
        if (list === null) seats = "none";
        else if (Array.isArray(list) && list.every((s) => typeof s === "string" && SEAT.test(s))) seats = new Set(list);
      } catch { seats = null; }
      cache.set(hostId, { at: now(), seats });
      return seats;
    })().finally(() => reading.delete(hostId));
    reading.set(hostId, p);
    return p;
  }
  /** @param {string} hostId @param {boolean} stale */
  async function seatsOf(hostId, stale) {
    const hit = cache.get(hostId), age = hit ? now() - hit.at : Infinity;
    if (hit && age < ttlMs) return hit.seats;
    if (hit && stale && age < maxStaleMs) { refresh(hostId).catch(() => {}); return hit.seats; }
    return refresh(hostId);
  }
  return {
    /** @param {string} hostId @param {string} seat @param {{ stale?: boolean }} [o] @returns {Promise<"protected" | "open" | "unknown">} */
    async state(hostId, seat, { stale = false } = {}) {
      if (!HOST_ID.test(String(hostId)) || !SEAT.test(String(seat))) return "unknown";
      const seats = await seatsOf(hostId, stale);
      return seats === null ? "unknown" : seats === "none" || !seats.has(seat) ? "open" : "protected";
    },
    /** Forget what was read, so the next check asks Core again (after a configuration change Studio hears about). */
    forget() { cache.clear(); },
  };
}

// Core's read-back of a paired machine's list: that machine's entry in this Studio's own host registry, as GET /api/hosts returns it,
// `hosts[].typing_off: ["member@rig", ...]` (Core's field; set in hosts.yaml or by POST /api/hosts/update).
// An entry without the field (an older Core, or none set) has no list: nothing is protected and nothing is said to be. A registry read
// that fails, or that doesn't list the machine, is "couldn't answer now".
export const HOSTS_PATH = "/api/hosts";
/** @param {(p: string) => Promise<{ status?: number, body?: any } | null>} get Core's GET (host.mjs daemon) @param {string} hostId */
export async function readProtected(get, hostId) {
  const r = await get(HOSTS_PATH);
  const hosts = Array.isArray(r?.body?.hosts) ? r.body.hosts : Array.isArray(r?.body) ? r.body : null;
  if (r?.status !== 200 || !hosts) throw new Error("Core's host registry couldn't be read now");
  const entry = hosts.find((h) => h && h.id === hostId);
  if (!entry) throw new Error("that machine isn't in Core's host registry");
  return Object.hasOwn(entry, "typing_off") ? entry.typing_off : null;
}
