// @ts-check
// Sign-ins on the fleet's other machines, read from the home Studio: for every machine home's Core has paired, which of its agents are
// waiting for Claude or Codex to be signed in (Core's own startup state, read through home's Core: machines.mjs agentOf's signinNeeded), and
// where that machine's supported sign-in flow is (its own Studio's Sign-ins, from the host entry's `page` note, else the exact step on it).
// Read only: signing in happens on that machine; nothing here carries a login across machines.
//   GET / -> { ok, machines: [{ id, name, state: "fresh" | "kept" | "partial" | "unreadable", readAt?, unread?: [rig], page?, ssh?, needs: [{ app, agents: [{ name, seat, attach? }] }] }] }
// Each machine's agents come from machines.mjs (its own keep and outage rules), 4 machines at a time. Only names, seat ids, the attach
// command and the app leave this server.
import machinesDefault from "./machines.mjs";

export const AT_ONCE = 4;
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const APPS = /** @type {const} */ (["claude", "codex"]);

/** Run fn over list, at most n at a time. @template T, R @param {T[]} list @param {number} n @param {(t: T) => Promise<R>} fn */
async function pool(list, n, fn) {
  const out = new Array(list.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k]); } }));
  return out;
}

/** One machine's sign-in needs, from its agents (machines.mjs agentOf rows). A seat that isn't running there (stopped, exited, detached)
 *  keeps its last startup's sign-in state in Core, but nothing waits on it: it's not counted. @param {any[]} agents */
const NOT_RUNNING = new Set(["stopped", "exited", "detached"]);
export function needsOf(agents) {
  return APPS.map((app) => ({ app, agents: (Array.isArray(agents) ? agents : []).filter((a) => a?.signinNeeded === app && !NOT_RUNNING.has(a?.state))
    .map((a) => ({ name: String(a.name ?? a.seat), seat: String(a.seat), ...(typeof a.attach === "string" && a.attach ? { attach: a.attach } : {}) })) }))
    .filter((n) => n.agents.length);
}

export function createSignins({ machines = machinesDefault } = {}) {
  return async function handle(/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ { path: p, daemon, json }) {
    if (req.method !== "GET" || (p !== "/" && p !== "")) return false;
    const get = (/** @type {string} */ x) => daemon.get(x);
    const list = await machines.machines(get).catch(() => ({ machines: [], why: "list" }));
    const ms = (list.machines ?? []).filter((/** @type {any} */ m) => m && typeof m.id === "string" && HOST_ID.test(m.id));
    if (list.why && !ms.length) return json(200, { ok: false, why: "This Studio's machines couldn't be read just now." }), true;
    const read = await pool(ms, AT_ONCE, async (/** @type {any} */ m) => {
      const r = await machines.agents(get, m.id).catch(() => null);
      const agents = r?.status === 200 && Array.isArray(r.body?.agents) ? r.body.agents : null;
      const machine = r?.body?.machine ?? m;
      const base = { id: m.id, name: String(machine.name ?? m.name), ...(typeof machine.page === "string" ? { page: machine.page } : {}), ...(typeof machine.ssh === "string" ? { ssh: machine.ssh } : {}) };
      // machines.agents answers a machine it can't reach, with nothing kept, as 200 with a why and no agents: that's unread, never
      // "All signed in". A kept list (as of its read) still says what it was waiting for.
      const kept = typeof r?.body?.readAt === "string";
      if (!agents || (r?.body?.why && !kept)) return { ...base, state: "unreadable", needs: [] };
      // Some of its rigs unread: what was read is said, and the unread rigs are named, never an all-clear.
      const unread = Array.isArray(r.body.unreadRigs) ? r.body.unreadRigs.map((/** @type {any} */ u) => String(u?.rig ?? u)).filter(Boolean).slice(0, 20) : [];
      return { ...base, state: kept ? "kept" : unread.length ? "partial" : "fresh", ...(kept ? { readAt: r.body.readAt } : {}), ...(unread.length ? { unread } : {}), needs: needsOf(agents) };
    });
    return json(200, { ok: true, machines: read }), true;
  };
}
export default createSignins();
