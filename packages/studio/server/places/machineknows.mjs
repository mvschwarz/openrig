// @ts-check
// "What it knows" for an agent on a paired machine: its seat's LEARNED.md and RECAP.md are kept on that machine. This version of OpenRig
// can't read another machine's seat knowledge (its Core answers ?host= from THIS machine's folders, which would read as the other's), so
// nothing is asked: the tab says where the knowledge is and where it shows. The local Agent page reads this machine's own seat folders
// itself (lib/seatknow.mjs) and is unaffected.
//   GET /<machine>/<seat>/knows   -> { ok: false, why }
// The machine is one home's registry lists now (machines.mjs); a machine it doesn't list, or a seat OpenRig can't name, is refused.
import machinesDefault from "./machines.mjs";

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEAT = /^[^\s@]{1,120}@[^\s@]{1,120}$/;
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export const KNOWS_WORDS = Object.freeze({
  elsewhere: (/** @type {string} */ m) => `What this agent knows is kept on ${m} and shows in ${m}'s own Studio. This version of OpenRig can't show it here yet.`,
  seat: "This agent has no seat folder OpenRig can name.",
  machine: "That machine isn't connected to your Studio.",
});

/** @param {{ machines?: any }} [o] */
export function createMachineKnows({ machines = machinesDefault } = {}) {
  return async function handle(/** @type {any} */ req, /** @type {any} */ _res, /** @type {any} */ { path: p, daemon, json }) {
    const m = /^\/([^/]{1,64})\/([^/]{1,250})\/knows$/.exec(String(p ?? ""));
    if (!m) return false;
    if (req.method !== "GET") return json(405, { ok: false, why: "What it knows is read only." }), true;
    let seat; try { seat = decodeURIComponent(m[2]); } catch { return json(400, { ok: false, why: KNOWS_WORDS.seat }), true; }
    if (!HOST_ID.test(m[1]) || !SEAT.test(seat)) return json(404, { ok: false, why: KNOWS_WORDS.machine }), true;
    const get = (/** @type {string} */ x) => daemon.get(x);
    const list = await machines.machines(get).catch(() => ({ machines: [] }));
    const mach = (list?.machines ?? []).find((/** @type {any} */ x) => x?.id === m[1]);
    if (!mach) return json(404, { ok: false, why: KNOWS_WORDS.machine }), true;
    const at = seat.lastIndexOf("@");
    if (!SAFE.test(seat.slice(0, at)) || !SAFE.test(seat.slice(at + 1))) return json(200, { ok: false, why: KNOWS_WORDS.seat }), true;
    // The same answer for the tab and for one of its files (?name=).
    return json(200, { ok: false, why: KNOWS_WORDS.elsewhere(String(mach.name ?? mach.id)) }), true;
  };
}

export default createMachineKnows();
