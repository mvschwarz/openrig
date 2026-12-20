// @ts-check
// Your machines' work, read from the home Studio: every machine home's Core has paired, through home's Core and its existing pairing (Core's
// read-through; nothing else relays it). A home Studio that runs no teams of its own shows the other machines' work.
//   GET / -> { ok, machines: [{ id, name, state: "fresh" | "stale" | "older" | "unreadable", readAt?, truncated?, bookkeeping?: n, items: [...] }],
//              coverage: { machines, read, unread: [names], older: [names] } }
//   GET /today -> { ok, day, machines: [{ id, name, state, waiting?, waitingBounded?, finished?, finishedBounded? }] }: Home's line per machine
// Each machine: its active rows (activeOnly) from GET /api/queue/list?host=<id>, at most MAX_ITEMS, every listed machine at once (AT_ONCE,
// the machine list's own cap), each bounded by READ_MS: one round is READ_MS at worst, never several in batches, and a slow
// machine never holds another. Honest states: a machine whose Core refuses the read-through (an older home Core, before the queue read-through) is "older";
// one that can't be read now keeps its last good list with its time (stale) for KEEP_MS, then reads "unreadable", never as no work.
// Only these fields leave this server: ids, titles, states, the seat it's for and who sent it, its project/mission/slice tags, times, and
// what it's blocked on.
import machinesDefault from "./machines.mjs";
import { workBookkeeping, isOpenRigHousekeeping } from "./lib/housekeeping.mjs";
import { zoneOf, localDay } from "./lib/press-read.mjs";

export const MAX_ITEMS = 200;
export const KEEP_MS = 10 * 60_000;
export const AT_ONCE = 20;   // = machines.mjs MAX_MACHINES: every machine in one round
export const READ_MS = 8000;
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const str = (/** @type {unknown} */ v, max = 300) => (typeof v === "string" && v ? v.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, max) : null);
/** A tag's value ("mission:<id>" → "<id>"), the first one of that kind. @param {unknown} tags @param {string} kind */
const tagOf = (tags, kind) => {
  for (const t of Array.isArray(tags) ? tags : typeof tags === "string" ? tags.split(",") : []) {
    const s = String(t).trim();
    if (s.startsWith(`${kind}:`) && s.length > kind.length + 1) return s.slice(kind.length + 1, kind.length + 1 + 120);
  }
  return null;
};

/** One row as the page shows it. @param {any} r */
export function rowOf(r) {
  if (!r || typeof r !== "object" || typeof r.qitemId !== "string") return null;
  return {
    id: r.qitemId, title: str(r.summary, 200) ?? str(r.body, 200) ?? r.qitemId, state: str(r.state, 32), to: str(r.destinationSession, 241),
    from: str(r.sourceSession, 241), project: tagOf(r.tags, "project"), mission: tagOf(r.tags, "mission"), slice: tagOf(r.tags, "slice"),
    updatedAt: str(r.tsUpdated ?? r.updatedAt, 40), blockedOn: str(r.blockedOn, 160),
  };
}
const rowsOf = (/** @type {any} */ body) => (Array.isArray(body) ? body : Array.isArray(body?.items) ? body.items : Array.isArray(body?.qitems) ? body.qitems : null);
/** Core refused the read-through (an older home Core): 403 read_through_path_not_allowed. @param {any} r */
const older = (r) => r?.status === 403 && /read_through/.test(String(r.body?.error ?? r.body?.code ?? ""));

/** Run fn over list, at most n at a time. @template T, R @param {T[]} list @param {number} n @param {(t: T) => Promise<R>} fn */
async function pool(list, n, fn) {
  const out = new Array(list.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k]); } }));
  return out;
}

export function createFleetWork({ machines = machinesDefault, now = Date.now, readMs = READ_MS } = {}) {
  /** @type {Map<string, { at: number, items: any[], truncated: boolean, bookkeeping?: number }>} */
  const kept = new Map();
  /** One machine's active work. @param {(p: string) => Promise<any>} get @param {{ id: string, name: string }} m */
  async function readMachine(get, m) {
    const base = { id: m.id, name: m.name };
    let timer;
    const r = await Promise.race([get(`/api/queue/list?activeOnly=1&compact=1&limit=${MAX_ITEMS}&host=${encodeURIComponent(m.id)}`).catch(() => null),
      new Promise((ok) => { timer = setTimeout(() => ok(null), readMs); })]).finally(() => clearTimeout(timer));
    if (older(r)) return { ...base, state: "older", items: [] };
    const rows = r?.status === 200 ? rowsOf(r.body) : null;
    if (rows) {
      // Work shows work, not bookkeeping: Core's own records (a team notice, a stream intake, a permission ask, an answer row) are folded
      // into a count, the local view's rule (lib/housekeeping.mjs workBookkeeping), and so are Core's own system rows the local list never
      // makes items of (isOpenRigHousekeeping: a stuck-sweep or recovery finding, a backlog notice, a wake escalation).
      const work = rows.filter((r) => !workBookkeeping(r) && !isOpenRigHousekeeping(r)), bookkeeping = rows.length - work.length;
      const items = work.map(rowOf).filter((x) => !!x).slice(0, MAX_ITEMS);
      // Core lists at most the limit asked; a full page may have more behind it (the read-through's answer carries no headers here).
      const truncated = rows.length >= MAX_ITEMS;
      kept.set(m.id, { at: now(), items, truncated, bookkeeping });
      return { ...base, state: "fresh", readAt: now(), items, ...(bookkeeping ? { bookkeeping } : {}), ...(truncated ? { truncated: true } : {}) };
    }
    const k = kept.get(m.id);
    if (k && now() - k.at <= KEEP_MS) return { ...base, state: "stale", readAt: k.at, items: k.items, ...(k.bookkeeping ? { bookkeeping: k.bookkeeping } : {}), ...(k.truncated ? { truncated: true } : {}) };
    return { ...base, state: "unreadable", items: [] };
  }

  /** One machine's work finished on the owner's day: its done rows updated in the last 26 h (every time zone's day fits), counted when their
   *  update falls on that day in the owner's zone. Work, not bookkeeping (the same fold as the active read). null when it can't be read.
   *  @param {(p: string) => Promise<any>} get @param {{ id: string }} m @param {string} day @param {string | null} tz */
  async function finishedToday(get, m, day, tz) {
    const since = new Date(now() - 26 * 3600_000).toISOString();
    let timer;
    const r = await Promise.race([get(`/api/queue/list?state=done&updatedSince=${encodeURIComponent(since)}&compact=1&limit=${MAX_ITEMS}&host=${encodeURIComponent(m.id)}`).catch(() => null),
      new Promise((ok) => { timer = setTimeout(() => ok(null), readMs); })]).finally(() => clearTimeout(timer));
    const rows = r?.status === 200 ? rowsOf(r.body) : null;
    if (!rows) return null;
    // An older Core that ignores updatedSince lists its newest done rows: the day test below still counts only today's.
    const on = rows.filter((x) => !workBookkeeping(x) && !isOpenRigHousekeeping(x)).filter((x) => {
      const t = Date.parse(x?.tsUpdated ?? x?.updatedAt ?? ""); return Number.isFinite(t) && localDay(new Date(t), tz) === day;
    });
    return { n: on.length, bounded: rows.length >= MAX_ITEMS };
  }

  /** Home's line per linked machine: what it finished today and what's waiting,
   *  read live. Waiting is Work's own read (readMachine: the same rows, kept the same way), so Home and Work never disagree. A machine that
   *  can't be read is said, never a zero. */
  async function today(get, cfg) {
    const list = await machines.machines(get).catch(() => ({ machines: [], why: "list" }));
    const ms = (list.machines ?? []).filter((/** @type {any} */ m) => m && typeof m.id === "string" && HOST_ID.test(m.id));
    if (list.why && !ms.length) return { ok: false, why: "This Studio's machines couldn't be read just now." };
    const tz = zoneOf(cfg), day = localDay(new Date(now()), tz);
    const read = await pool(ms, AT_ONCE, async (m) => {
      const [w0, f] = await Promise.all([readMachine(get, m), finishedToday(get, m, day, tz)]);
      const w = /** @type {any} */ (w0);
      if (w.state === "older") return { id: m.id, name: m.name, state: "older" };
      if (w.state === "unreadable") return { id: m.id, name: m.name, state: "unreadable" };
      return { id: m.id, name: m.name, state: w.state, ...(w.readAt ? { readAt: w.readAt } : {}), waiting: w.items.length, ...(w.truncated ? { waitingBounded: true } : {}),
        ...(f ? { finished: f.n, ...(f.bounded ? { finishedBounded: true } : {}) } : {}) };
    });
    return { ok: true, day, machines: read };
  }

  const handle = async function handle(req, res, { path: p, daemon, json, cfg }) {
    if (req.method === "GET" && (p === "/today" || p === "/today/")) return json(200, await today((x) => daemon.get(x), cfg)), true;
    if (req.method !== "GET" || (p !== "/" && p !== "")) return false;
    const get = (/** @type {string} */ x) => daemon.get(x);
    const list = await machines.machines(get).catch(() => ({ machines: [], why: "list" }));
    const ms = (list.machines ?? []).filter((/** @type {any} */ m) => m && typeof m.id === "string" && HOST_ID.test(m.id));
    if (list.why && !ms.length) return json(200, { ok: false, why: "This Studio's machines couldn't be read just now." }), true;
    const read = await pool(ms, AT_ONCE, (m) => readMachine(get, m));
    const named = (/** @type {string} */ s) => read.filter((x) => x.state === s).map((x) => x.name);
    return json(200, { ok: true, machines: read,
      coverage: { machines: read.length, read: read.filter((x) => x.state === "fresh").length, unread: [...named("unreadable"), ...named("stale")], older: named("older") } }), true;
  };
  handle.today = today;
  return handle;
}
export default createFleetWork();
