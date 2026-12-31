// @ts-check
// "Ask <agent>" for a seat on another of the person's machines.
// Until Core relays Talk across machines, asking a paired seat is a queue row to it with a nudge, which home's Core forwards by hostId
// (routes/queue.ts /create: the whole body, nudge included, to that machine's daemon). The one cross-host write this Studio makes besides
// Needs you's actions, and it is narrow on both sides:
//   - here: the machine is one home's registry lists (machines.mjs, never a raw id from the page), the seat is one that machine lists now,
//     the words are 1-4000 characters, and the row is sent as the verified person (the same actor Needs you's answers use);
//   - in host.mjs: daemonPost lets a queue create through only in exactly this shape (studioAsk: tag studio-ask, a hostId, nudge, no other
//     field), so no other place server can create rows.
//   POST /<machine id>  { seat, text }  ->  { ok: true, outcome: "sent", id? } | { ok: false, outcome: "refused" | "unknown", why }
import { DOOR_SOMEONE } from "./lib/door-someone.mjs";
import machinesDefault from "./machines.mjs";
import { pairedNameOf } from "../../web/places/agents/names.mjs";   // one name per machine, as the Agents tree shows it

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEAT = /^[^\s@]{1,120}@[^\s@]{1,120}$/;
export const ASK_TAG = "studio-ask";
// A linked machine's agent answered an Ask in its terminal, then tried to send the answer back as a new row,
// which a one-way link can't carry ("no route to host-…"), and left the request pending. Work showed it pending for good, though the
// page says "its answer shows in Work". The row now says where the answer goes: on the row itself, as its resolution, which Work reads
// (machinequeue.mjs detailOf's answer). Core's limit is 4000 characters for the whole body, so the person's words get 4000 less this line.
// The answer goes in a file, never on a shell line: inside double quotes, backticks or $( ) in an answer would run. A machine whose rig
// predates --resolution-file takes it in single quotes instead.
export const ANSWER_ON_ROW = "(Answer by closing this request with your answer: write it to a file (not through a shell), then run rig queue update <this request's id> --state done --closure-reason no-follow-on --resolution-file <that file>. If that rig has no --resolution-file, put the answer in single quotes after --resolution, writing each ' in it as '\\''. I read the answer from my Studio. No reply row is needed.)";
/** The line before the file form, still on Asks sent then: like the current one, it's never shown back to the person. */
export const ANSWER_ON_ROW_BEFORE = "(Answer by closing this request with your answer: rig queue update <this request's id> --state done --closure-reason no-follow-on --resolution \"<your answer>\". I read the answer from my Studio. No reply row is needed.)";
export const askBody = (/** @type {string} */ words) => `${words}\n\n${ANSWER_ON_ROW}`;
export const MAX_ASK = 4000 - askBody("").length;
// The refusals are worded as given; "not sent" and "couldn't confirm" match the composer (the page names the agent).
export const AWORDS = Object.freeze({
  which: "Which agent?",
  empty: "Write what you'd like to ask.",
  long: `That's longer than ${MAX_ASK} characters. Shorten it and send again.`,
  machine: "That machine isn't connected to your Studio.",
  seat: (name) => `That agent isn't on ${name} now.`,
  refused: "Not sent. Your question is still here, so try again.",
  unknown: "We couldn't confirm it was sent. Check the agent's work before asking again.",
});

/** The row as Core takes it: exactly these fields (host.mjs's studioAsk allows nothing else). */
/** The tag that carries who sent an Ask when it goes as someone else (Core's row has no field for it; the tag travels with the row). */
export const actedByTag = (/** @type {string} */ who) => `acted-by:${who}`;
export function askRow({ hostId, seat, actor, text, actedBy = null }) {
  const words = String(text).trim();
  const first = words.split("\n")[0].slice(0, 120);
  return { hostId, destinationSession: seat, sourceSession: actor, body: askBody(words), summary: first, nudge: true, tags: [ASK_TAG, ...(actedBy ? [actedByTag(actedBy)] : [])] };
}

/** Who a write goes as (needs.mjs's rule): the verified person, or the local desk's own seat; anyone else admitted (no person of their own
 *  here) writes as the viewed person, or Core's person at the terminal, never refused. Behind a door (actorLocal false) the view never
 *  decides who acts: someone with no person writes as Core's person at the terminal, with who wrote it beside (actedByOf). */
export const actorOf = (v) => (v?.actorEntityId ? `${v.actorEntityId}@external` : v?.actorSession
  || (v?.actorLocal !== false && typeof v?.entityId === "string" && v.entityId && !v.unattributed ? `${v.entityId}@external` : "human@host"));
/** Who actually sent it when the write goes as someone else (carried in the request, so the other machine has it): the admitted person's
 *  verified email, or on the local route this computer's person (human@host); null when the write already goes as them. */
export const actedByOf = (/** @type {any} */ v, /** @type {string} */ actor) => {
  if (v?.actorEntityId || v?.actorSession) return null;
  // Behind a door, someone with no person and no email is named as that, never left as whoever the write goes as.
  const who = typeof v?.admittedEmail === "string" && v.admittedEmail ? v.admittedEmail : v?.actorLocal ? "human@host" : v?.actorLocal === false ? DOOR_SOMEONE : null;
  return who && who !== actor ? who : null;
};

export function createMachineAsk({ machines = machinesDefault, log = (/** @type {string} */ l) => console.error(l) } = {}) {
  return async function handle(req, res, { path: p, viewer, daemon, json, readBody }) {
    const m = /^\/([^/]{1,64})$/.exec(String(p ?? ""));
    if (!m) return false;
    if (req.method !== "POST") return json(405, { ok: false, why: "Use the Ask button." }), true;
    const actor = actorOf(viewer), actedBy = actedByOf(viewer, actor);
    let b; try { b = JSON.parse((await readBody()) || "{}"); } catch { return json(400, { ok: false, outcome: "refused", why: AWORDS.which }), true; }
    const seat = typeof b?.seat === "string" ? b.seat : "", text = typeof b?.text === "string" ? b.text.trim() : "";
    if (!SEAT.test(seat)) return json(400, { ok: false, outcome: "refused", why: AWORDS.which }), true;
    if (!text) return json(400, { ok: false, outcome: "refused", why: AWORDS.empty }), true;
    if (text.length > MAX_ASK) return json(400, { ok: false, outcome: "refused", why: AWORDS.long }), true;
    // The machine and the seat as home's Core lists them now, never as the page says.
    const get = (x) => daemon.get(x);
    if (!HOST_ID.test(m[1])) return json(404, { ok: false, outcome: "refused", why: AWORDS.machine }), true;
    const list = await machines.machines(get).catch(() => ({ machines: [] }));
    const mach = (list.machines ?? []).find((x) => x.id === m[1]);
    if (!mach) return json(404, { ok: false, outcome: "refused", why: AWORDS.machine }), true;
    const agents = await machines.agents(get, mach.id).catch(() => null);
    if (!agents || agents.status !== 200 || !(agents.body?.agents ?? []).some((a) => a?.seat === seat) || agents.body?.readAt)
      return json(409, { ok: false, outcome: "refused", why: AWORDS.seat(pairedNameOf(mach.name, mach.id, agents?.body?.agents)) }), true;
    const r = await daemon.post("/api/queue/create", askRow({ hostId: mach.id, seat, actor, text, actedBy }));
    // A timeout or a 5xx after sending may have been recorded: never "sent".
    if (!r || r.status === 0 || r.status === undefined || r.status >= 500) return json(200, { ok: false, outcome: "unknown", why: AWORDS.unknown }), true;
    if (r.status >= 400) return json(r.status === 403 ? 403 : 400, { ok: false, outcome: "refused", why: AWORDS.refused }), true;
    const id = typeof r.body?.qitemId === "string" ? r.body.qitemId : typeof r.body?.qitem?.qitemId === "string" ? r.body.qitem.qitemId : null;
    // The row carries who it went as, and who typed it when that's someone else (its acted-by tag); this host's log keeps it too.
    if (actedBy) log(`studio-ui ask: ${id ?? "a request"} to ${seat} on ${mach.id} sent as ${actor}, typed by ${actedBy}`);
    return json(200, { ok: true, outcome: "sent", ...(id ? { id } : {}) }), true;
  };
}

export default createMachineAsk();
