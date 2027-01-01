// @ts-check
// A paired seat's work, read and acted on from the home Studio (the paired-machine goal). Everything goes through home's
// Core and its existing pairing, never a hosted or hub relay:
//   - the list and one row: Core's read-through (GET /api/queue/list and /api/queue/<id> with ?host=<id>), which home's Core
//     forwards with the pairing's bearer and answers verbatim;
//   - an action on a row: Core's mission-control action with hostId (the same forward Needs you uses), one of hold, drop, resolve and
//     annotate, with the row's revision and the action's operation id. Core answers a retried resolve from its record by that id (it
//     compares the revision only for answer, resolve, approve and deny); hold, drop and a note have no such guard there, so nothing here
//     ever resends: an unknown answer re-reads the row, and the person decides.
// The machine is one home's registry lists now and the seat one that machine lists now (machines.mjs; never a raw id from the page); a row
// is shown or acted on only when it's that seat's own. Only these fields leave this server: ids, summaries, states, times, who it's from,
// and a row's body and questions on its own detail. Honest states: a read that fails keeps the last good list with its time (stale), an
// older home Core says so, and an action whose answer is lost is "unknown", never "failed".
//   GET  /<machine>/<seat>/work              { ok, state: "fresh" | "stale" | "unreadable" | "older", readAt?, items: [...] }
//   GET  /<machine>/<seat>/work/<qitemId>    { ok, item } | { ok: false, outcome, why }
//   POST /<machine>/<seat>/work/<qitemId>    { verb, text, revision?, operationId } -> { ok, outcome: "done" | "unknown" | "refused", item?, why? }
import { DOOR_SOMEONE } from "./lib/door-someone.mjs";
import machinesDefault from "./machines.mjs";
import { relayed } from "./needs.mjs";
import { ANSWER_ON_ROW, ANSWER_ON_ROW_BEFORE } from "./machineask.mjs";
import { workBookkeeping, isOpenRigHousekeeping } from "./lib/housekeeping.mjs";
/** The person's own words of an Ask: the line this Studio added for the agent (where its answer goes) isn't shown back to them. */
// An Ask sent before the answer moved to a file carries the earlier line, which isn't shown either.
const ASK_TAILS = [ANSWER_ON_ROW, ANSWER_ON_ROW_BEFORE].map((line) => `\n\n${line}`);
export const shownBody = (/** @type {string} */ b) => { const tail = ASK_TAILS.find((t) => b.endsWith(t)); return tail ? b.slice(0, -tail.length) : b; };

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEAT = /^[^\s@]{1,120}@[^\s@]{1,120}$/;
const QITEM = /^qitem-[A-Za-z0-9-]{1,120}$/;
const OP = /^[A-Za-z0-9_-]{8,80}$/;
// Core's decisionRevision is an opaque string ('dr1-<hex>'; a number in older records): passed back exactly as read, never parsed.
const REV = /^[A-Za-z0-9_-]{1,120}$/;
const revOf = (v) => (Number.isInteger(v) || (typeof v === "string" && REV.test(v)) ? v : null);
export const KEEP_MS = 10 * 60_000;      // a list that can't be read shows its last good copy this long, with when (machines.mjs's rule)
export const MAX_ITEMS = 50;
export const MAX_TEXT = 2000;
/** The actions a person can take on a paired seat's row (Core's mission-control verbs; docs/as-built/architecture/mission-control.md). */
export const VERBS = Object.freeze(["hold", "drop", "resolve", "annotate"]);
/** Each verb's own words field, as Core takes it. */
const FIELD = { hold: "reason", drop: "reason", resolve: "decision", annotate: "annotation" };

const str = (v, max = 300) => (typeof v === "string" && v ? v.slice(0, max) : null);
const when = (v) => { const t = typeof v === "number" ? v : Date.parse(String(v ?? "")); return Number.isFinite(t) ? t : null; };
/** The viewer's own person id (the bare entity id their Asks go out under), so the page can say "From you". */
const meOf = (v) => (typeof v?.actorEntityId === "string" && v.actorEntityId ? { me: v.actorEntityId } : {});
/** Who a write goes as (needs.mjs's rule): the verified person, or the local desk's own seat; anyone else admitted (no person of their own
 *  here) writes as the viewed person, or Core's person at the terminal, never refused. Behind a door (actorLocal false) the view never
 *  decides who acts: someone with no person writes as Core's person at the terminal, with who wrote it beside (actedByOf). */
const actorOf = (v) => (v?.actorEntityId ? `${v.actorEntityId}@external` : v?.actorSession
  || (v?.actorLocal !== false && typeof v?.entityId === "string" && v.entityId && !v.unattributed ? `${v.entityId}@external` : "human@host"));
/** Who actually sent it when the write goes as someone else (carried in the request, so the other machine has it): the admitted person's
 *  verified email, or on the local route this computer's person (human@host); null when the write already goes as them. */
export const actedByOf = (/** @type {any} */ v, /** @type {string} */ actor) => {
  if (v?.actorEntityId || v?.actorSession) return null;
  // Behind a door, someone with no person and no email is named as that, never left as whoever the write goes as.
  const who = typeof v?.admittedEmail === "string" && v.admittedEmail ? v.admittedEmail : v?.actorLocal ? "human@host" : v?.actorLocal === false ? DOOR_SOMEONE : null;
  return who && who !== actor ? who : null;
};

/** One row as the page may see it in a list: no body, no tags beyond what a person reads. */
export function rowOf(r) {
  if (!r || typeof r !== "object") return null;
  const id = str(r.qitemId ?? r.qitem_id, 140);
  if (!id || !QITEM.test(id)) return null;
  return { id, summary: str(r.summary, 200) ?? "", state: str(r.state, 40) ?? "unknown", from: str(r.sourceSession ?? r.source_session, 250),
    to: str(r.destinationSession ?? r.destination_session, 250), priority: str(r.priority, 20), updatedAt: when(r.tsUpdated ?? r.ts_updated ?? r.updatedAt),
    // The row's decision revision (Core's detail decisionRevision): the action's expectedRevision, which Core compares
    // for answer, resolve, approve and deny, so a row that changed since the person read it is refused, never overwritten.
    blockedOn: str(r.blockedOn ?? r.blocked_on, 250), revision: revOf(r.decisionRevision) };
}
/** One row's detail: the list fields plus its body and its questions (what the agent was asked to do). */
export function detailOf(r) {
  const row = rowOf(r);
  if (!row) return null;
  const qs = Array.isArray(r.humanQuestions ?? r.human_questions) ? (r.humanQuestions ?? r.human_questions) : [];
  return { ...row, body: shownBody(str(r.body, 8000) ?? ""), questions: qs.slice(0, 10).map((q) => str(q?.question ?? q?.text, 500)).filter(Boolean),
    closure: str(r.closureReason ?? r.closure_reason, 60),
    // What the agent answered when it closed the row (Core's resolution: an Ask's answer is there, and the page said
    // "its answer shows in Work" while showing only the question).
    answer: str(r.resolution, 8000) ?? "" };
}
/** The rows Core's list answered, in whatever envelope it used. */
const rowsOf = (b) => (Array.isArray(b) ? b : Array.isArray(b?.items) ? b.items : Array.isArray(b?.qitems) ? b.qitems : Array.isArray(b?.rows) ? b.rows : null);
/** An older home Core: its read-through doesn't allow these paths yet (a newer Core adds them). */
const older = (r) => r?.status === 403 && r?.body?.error === "read_through_path_not_allowed";

export function createMachineQueue({ machines = machinesDefault, now = Date.now } = {}) {
  const kept = new Map();   // "<machine>|<seat>" -> { at, items }
  /** The machine and seat as home's Core lists them now: { mach } or { why } with the refusal's code. */
  async function check(daemon, machineId, seat) {
    if (!HOST_ID.test(machineId) || !SEAT.test(seat)) return { status: 404, why: "machine" };
    const get = (p) => daemon.get(p);
    const list = await machines.machines(get).catch(() => ({ machines: [] }));
    const mach = (list.machines ?? []).find((x) => x.id === machineId);
    if (!mach) return { status: 404, why: "machine" };
    const agents = await machines.agents(get, mach.id).catch(() => null);
    const listed = agents?.status === 200 && (agents.body?.agents ?? []).some((a) => a?.seat === seat);
    // A machine that can't be read now (kept as last seen, or unreachable with nothing kept: machines.agents' why): its seat can't be
    // confirmed, so nothing is acted on, but its kept list still shows (below).
    return { mach, listed, readable: agents?.status === 200 && !agents.body?.readAt && !agents.body?.why };
  }

  return async function handle(req, res, { path: p, viewer, daemon, json, readBody }) {
    const m = /^\/([^/]{1,64})\/([^/]{1,250})\/work(?:\/([^/]{1,140}))?$/.exec(String(p ?? ""));
    if (!m) return false;
    const [, machineId, seatRaw, qitemId] = m;
    let seat; try { seat = decodeURIComponent(seatRaw); } catch { return json(400, { ok: false, outcome: "refused", why: "seat" }), true; }
    const c = await check(daemon, machineId, seat);
    if (!c.mach) return json(c.status, { ok: false, outcome: "refused", why: c.why }), true;
    const key = `${c.mach.id}|${seat}`, enc = encodeURIComponent, host = `host=${enc(c.mach.id)}`;

    // The list.
    if (!qitemId && req.method === "GET") {
      if (!c.listed && c.readable) return json(409, { ok: false, outcome: "refused", why: "seat" }), true;
      const r = await daemon.get(`/api/queue/list?destinationSession=${enc(seat)}&limit=${MAX_ITEMS}&${host}`).catch(() => null);
      if (older(r)) return json(200, { ok: true, state: "older", items: [] }), true;
      const rows = r?.status === 200 ? rowsOf(r.body) : null;
      if (rows) {
        // Work shows work, not bookkeeping: Core's own records (a stuck-sweep or recovery finding, a team notice, an answer row) are folded
        // into a count, as fleet Work and the local list fold them (lib/housekeeping.mjs). A link to one of them (&item) still opens it.
        const mine = rows.filter((r) => r && (r.destinationSession ?? r.destination_session) === seat);
        const work = mine.filter((r) => !workBookkeeping(r) && !isOpenRigHousekeeping(r)), bookkeeping = mine.length - work.length;
        const items = work.map(rowOf).filter((x) => x && x.to === seat).slice(0, MAX_ITEMS);
        kept.set(key, { at: now(), items, bookkeeping });
        return json(200, { ok: true, state: "fresh", readAt: now(), items, ...(bookkeeping ? { bookkeeping } : {}), ...meOf(viewer) }), true;
      }
      // Couldn't read it now: the last good list, marked with when, while it's recent; otherwise said plainly. Never an empty queue.
      const k = kept.get(key);
      if (k && now() - k.at <= KEEP_MS) return json(200, { ok: true, state: "stale", readAt: k.at, items: k.items, ...(k.bookkeeping ? { bookkeeping: k.bookkeeping } : {}), ...meOf(viewer) }), true;
      return json(200, { ok: true, state: "unreadable", items: [] }), true;
    }

    if (!qitemId || !QITEM.test(qitemId)) return json(404, { ok: false, outcome: "refused", why: "item" }), true;
    // One row: read on that machine; shown only when it's this seat's own.
    const read = async () => {
      const r = await daemon.get(`/api/queue/${enc(qitemId)}?${host}`).catch(() => null);
      if (older(r)) return { older: true };
      const raw = r?.status === 200 ? (r.body?.qitem ?? r.body?.item ?? r.body) : null;
      const item = raw ? detailOf(raw) : null;
      if (!item) return { unreadable: true, status: r?.status ?? 0 };
      if (item.to !== seat) return { notMine: true };
      return { item };
    };
    if (req.method === "GET") {
      const got = await read();
      if (got.older) return json(200, { ok: false, outcome: "older" }), true;
      if (got.notMine) return json(404, { ok: false, outcome: "refused", why: "item" }), true;
      if (got.unreadable) return json(got.status === 404 ? 404 : 200, { ok: false, outcome: got.status === 404 ? "refused" : "unreadable", why: got.status === 404 ? "item" : undefined }), true;
      return json(200, { ok: true, item: got.item }), true;
    }

    // An action.
    if (req.method !== "POST") return json(405, { ok: false, outcome: "refused", why: "method" }), true;
    const actor = actorOf(viewer), actedBy = actedByOf(viewer, actor);
    let b; try { b = JSON.parse((await readBody()) || "{}"); } catch { return json(400, { ok: false, outcome: "refused", why: "verb" }), true; }
    const verb = VERBS.includes(b?.verb) ? b.verb : null, text = typeof b?.text === "string" ? b.text.trim() : "";
    if (!verb) return json(400, { ok: false, outcome: "refused", why: "verb" }), true;
    if (!text) return json(400, { ok: false, outcome: "refused", why: "empty" }), true;
    if (text.length > MAX_TEXT) return json(400, { ok: false, outcome: "refused", why: "long" }), true;
    if (!OP.test(String(b?.operationId ?? ""))) return json(400, { ok: false, outcome: "refused", why: "operation" }), true;
    // The seat confirmed NOW: a machine read only as last seen lists its seats from memory, so nothing is acted on there.
    if (!c.readable || !c.listed) return json(409, { ok: false, outcome: "refused", why: c.readable ? "seat" : "machine-unreachable" }), true;
    // The row as that machine has it now: this seat's own, and its revision for the action (a changed row is refused, not overwritten).
    const before = await read();
    if (before.older) return json(200, { ok: false, outcome: "older" }), true;
    if (before.notMine || (before.unreadable && before.status === 404)) return json(404, { ok: false, outcome: "refused", why: "item" }), true;
    if (before.unreadable) return json(200, { ok: false, outcome: "refused", why: "machine-unreachable" }), true;
    const rev = revOf(b?.revision) ?? before.item.revision;
    const r = relayed(await daemon.post("/api/mission-control/action", { verb, qitemId, actorSession: actor, [FIELD[verb]]: text,
      ...(rev !== null ? { expectedRevision: rev } : {}), auditNotes: { operationId: b.operationId, ...(actedBy ? { actedBy } : {}) }, hostId: c.mach.id }).catch(() => ({ status: 0, body: null })),
      c.mach.id, c.mach.unnamed ? null : c.mach.name);
    // A timeout, a dropped connection or a 5xx after sending may have run it there: never "failed", and nothing here retries.
    if (!r || !r.status || r.status >= 500) return json(200, { ok: false, outcome: "unknown" }), true;
    if (r.status >= 400) {
      // Core's own code says which refusal it is (its 409 covers several): only a changed decision is "changed" (a blocked
      // row that isn't waiting on a person answered qitem_not_leg1_parked, and "This request changed" wasn't true).
      const code = str(r.body?.error, 80) ?? str(r.body?.message, 300) ?? "";
      const why = /decision_revision_changed/.test(code) ? "changed" : /qitem_already_terminal/.test(code) ? "closed"
        : /qitem_not_leg1_parked/.test(code) ? "not-parked" : "refused";
      // Core's own sentence, when it gave one; never its bare code (relayed() carries the forwarded code as the message).
      const said = str(r.body?.message, 300);
      return json(200, { ok: false, outcome: "refused", why, said: said && !/^[a-z0-9_]+$/.test(said) ? said : null }), true;
    }
    // Done there: the row as it is now, read back, so the page shows the resulting state (or says it couldn't read it yet).
    const after = await read();
    return json(200, { ok: true, outcome: "done", ...(after.item ? { item: after.item } : {}) }), true;
  };
}

export default createMachineQueue();
