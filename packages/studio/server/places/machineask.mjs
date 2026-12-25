// @ts-check
// "Ask <agent>" for a seat on another of the person's machines.
// Until Core relays Talk across machines, asking a paired seat is a queue row to it with a nudge, which home's Core forwards by hostId
// (routes/queue.ts /create: the whole body, nudge included, to that machine's daemon). The one cross-host write this Studio makes besides
// Needs you's actions, and it is narrow on both sides:
//   - here: the machine is one home's registry lists (machines.mjs, never a raw id from the page), the seat is one that machine lists now,
//     the words are 1-4000 characters, and the row is sent as the verified person (the same actor Needs you's answers use);
//   - in host.mjs: daemonPost lets a queue create through only in exactly this shape (studioAsk: tag studio-ask, a hostId, nudge, no other
//     field), so no other place server can create rows.
//   POST /<machine id>  { seat, text, card? }  ->  { ok: true, outcome: "sent", id? } | { ok: false, outcome: "refused" | "unknown", why }
//   GET  /<machine id>/thread?card=<card id>    ->  { ok, state: "fresh" | "unreadable" | "older", lines: [...] }
// A Needs you card's conversation (card: the card's row id on that machine): each question is one Ask row tagged card:<id>, and its answer is
// that row's resolution, so the thread is correlated, saved on that machine with the card, and the same for every teammate who opens it.
import machinesDefault from "./machines.mjs";
import { pairedNameOf } from "../../web/places/agents/names.mjs";   // one name per machine, as the Agents tree shows it

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEAT = /^[^\s@]{1,120}@[^\s@]{1,120}$/;
export const ASK_TAG = "studio-ask";
// A linked machine's agent answered an Ask in its terminal, then tried to send the answer back as a new row,
// which a one-way link can't carry ("no route to host-…"), and left the request pending. Work showed it pending for good, though the
// page says "its answer shows in Work". The row now says where the answer goes: on the row itself, as its resolution, which Work reads
// (machinequeue.mjs detailOf's answer). Core's limit is 4000 characters for the whole body, so the person's words get 4000 less this line.
export const ANSWER_ON_ROW = "(Answer by closing this request with your answer: rig queue update <this request's id> --state done --closure-reason no-follow-on --resolution \"<your answer>\". I read the answer from my Studio. No reply row is needed.)";
export const askBody = (/** @type {string} */ words) => `${words}\n\n${ANSWER_ON_ROW}`;
export const MAX_ASK = 4000 - askBody("").length;
// The refusals are worded as given; "not sent" and "couldn't confirm" match the composer (the page names the agent).
export const AWORDS = Object.freeze({
  which: "Which agent?",
  empty: "Write what you'd like to ask.",
  long: `That's longer than ${MAX_ASK} characters. Shorten it and send again.`,
  machine: "That machine isn't connected to your Studio.",
  seat: (name) => `That agent isn't on ${name} now.`,
  // The machine's list couldn't be read now (off, unreachable, or only a last-seen copy): never "that agent isn't there".
  unreachable: (name) => `${name} couldn't be reached just now, so your question wasn't sent. It's still here: try again when ${name} is back.`,
  refused: "Not sent. Your question is still here, so try again.",
  unknown: "We couldn't confirm it was sent. Check the agent's work before asking again.",
});

/** The row as Core takes it: exactly these fields (host.mjs's studioAsk allows nothing else). */
/** The tag that carries who sent an Ask when it goes as someone else (Core's row has no field for it; the tag travels with the row). */
export const actedByTag = (/** @type {string} */ who) => `acted-by:${who}`;
/** The Needs you card an Ask is about (that card's row on the same machine): the card's thread is every Ask row with this tag. */
export const cardTag = (/** @type {string} */ id) => `card:${id}`;
/** A card id as a tag can carry it: the card's row id on its machine (letters, digits, dashes and underscores; no comma, space or colon). */
export const CARD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/;
export function askRow({ hostId, seat, actor, text, actedBy = null, card = null }) {
  const words = String(text).trim();
  const first = words.split("\n")[0].slice(0, 120);
  return { hostId, destinationSession: seat, sourceSession: actor, body: askBody(words), summary: first, nudge: true,
    tags: [ASK_TAG, ...(actedBy ? [actedByTag(actedBy)] : []), ...(card && CARD_ID.test(card) ? [cardTag(card)] : [])] };
}
export const THREAD_MAX = 30;
/** A sender as it was written, without the host Core stamps on a forwarded create (member@rig@<home> -> member@rig; queue.ts stampSelfHostSuffix). */
const unstamped = (/** @type {unknown} */ s) => (typeof s === "string" && s ? s.split("@").slice(0, 2).join("@") : null);
/** One Ask row as a line of a card's thread: the question as the person wrote it (the line for the agent cut off), who typed it (the acted-by
 *  person when someone wrote as another, else the sender without home's host stamp), whether that's the viewer, when, which agent, and its
 *  answer (the row's resolution) once it has one. Only these fields leave. actor: who the viewer writes as; me: who the viewer is (their
 *  acted-by when they write as someone else, else actor). */
export function threadLine(r, actor, me = actor) {
  const tags = Array.isArray(r?.tags) ? r.tags : [];
  const acted = tags.find((t) => typeof t === "string" && t.startsWith("acted-by:"));
  const raw = typeof r?.sourceSession === "string" ? r.sourceSession : null, from = unstamped(raw);
  const typist = acted ? acted.slice("acted-by:".length) : from;
  // The viewer's own question: by acted-by, or sent as them (matched like machinetalk: exact, or with a host stamp after it).
  const mine = acted ? typist === me : !!raw && me === actor && (raw === actor || raw.startsWith(`${actor}@`));
  const body = typeof r?.body === "string" ? r.body : "";
  const tail = `\n\n${ANSWER_ON_ROW}`;
  const state = typeof r?.state === "string" ? r.state : "unknown";
  const answer = state === "done" && typeof r?.resolution === "string" && r.resolution.trim() ? r.resolution.slice(0, 8000) : null;
  return { id: String(r?.qitemId ?? ""), q: (body.endsWith(tail) ? body.slice(0, -tail.length) : body).slice(0, 4000),
    by: typist, mine, at: String(r?.tsCreated ?? ""),
    to: typeof r?.destinationSession === "string" ? r.destinationSession : null, state, answer,
    answeredAt: answer ? String(r?.tsUpdated ?? "") : null, closure: typeof r?.closureReason === "string" ? r.closureReason : null,
    prev: typeof r?.handedOffFrom === "string" && r.handedOffFrom ? r.handedOffFrom : null, acted: !!acted };
}
/** A handed-on Ask is one line: Core's handoff copies the question to a successor (handedOffFrom = the original), so the successor's agent,
 *  state and answer go on its original's line and the copy isn't a second question. lines: oldest first. */
export function foldHandoffs(lines) {
  const byId = new Map(lines.map((l) => [l.id, l]));
  const rootOf = (l) => { let cur = l; for (let n = 0; cur.prev && byId.has(cur.prev) && n < THREAD_MAX; n++) cur = byId.get(cur.prev); return cur; };
  const out = new Map();
  // A successor whose original fell outside the rows read: its sender is the agent that handed it on, so it's no one's question by name
  // unless an acted-by came with it.
  for (const l of lines) if (!(l.prev && byId.has(l.prev))) out.set(l.id, l.prev && !l.acted ? { ...l, by: null, mine: false } : { ...l });
  for (const l of lines) {
    if (!(l.prev && byId.has(l.prev))) continue;
    const root = out.get(rootOf(l).id);
    // passedFrom: the agent first asked (the card's owner, usually), so the page says who passed it to whom and names the answerer.
    if (root) Object.assign(root, { passedFrom: root.passedFrom ?? root.to, to: l.to, state: l.state, answer: l.answer, answeredAt: l.answeredAt, closure: l.closure });
  }
  return [...out.values()].map(({ prev, acted, ...l }) => l);
}

/** Who a write goes as (needs.mjs's rule): the verified person, or the local desk's own seat; anyone else admitted (no person of their own
 *  here) writes as the viewed person, or Core's person at the terminal, never refused. */
const actorOf = (v) => (v?.actorEntityId ? `${v.actorEntityId}@external` : v?.actorSession
  || (typeof v?.entityId === "string" && v.entityId && !v.unattributed ? `${v.entityId}@external` : "human@host"));
/** Who actually sent it when the write goes as someone else (carried in the request, so the other machine has it): the admitted person's
 *  verified email, or on the local route this computer's person (human@host); null when the write already goes as them. */
export const actedByOf = (/** @type {any} */ v, /** @type {string} */ actor) => {
  if (v?.actorEntityId || v?.actorSession) return null;
  const who = typeof v?.admittedEmail === "string" && v.admittedEmail ? v.admittedEmail : v?.actorLocal ? "human@host" : null;
  return who && who !== actor ? who : null;
};

export function createMachineAsk({ machines = machinesDefault, log = (/** @type {string} */ l) => console.error(l) } = {}) {
  return async function handle(req, res, { path: p, viewer, daemon, json, readBody }) {
    const t = /^\/([^/]{1,64})\/thread$/.exec(String(p ?? ""));
    if (t) { await thread(req, t[1], { viewer, daemon, json }); return true; }
    const m = /^\/([^/]{1,64})$/.exec(String(p ?? ""));
    if (!m) return false;
    if (req.method !== "POST") return json(405, { ok: false, why: "Use the Ask button." }), true;
    const actor = actorOf(viewer), actedBy = actedByOf(viewer, actor);
    let b; try { b = JSON.parse((await readBody()) || "{}"); } catch { return json(400, { ok: false, outcome: "refused", why: AWORDS.which }), true; }
    const seat = typeof b?.seat === "string" ? b.seat : "", text = typeof b?.text === "string" ? b.text.trim() : "";
    const card = typeof b?.card === "string" && CARD_ID.test(b.card) ? b.card : null;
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
    const shown = pairedNameOf(mach.name, mach.id, agents?.body?.agents);
    // A read that failed, or that came back as a last-seen copy (readAt), says the machine couldn't be reached; only a fresh list without
    // the agent says the agent isn't there.
    if (!agents || agents.status !== 200 || agents.body?.readAt) return json(409, { ok: false, outcome: "refused", why: AWORDS.unreachable(shown) }), true;
    if (!(agents.body?.agents ?? []).some((a) => a?.seat === seat)) return json(409, { ok: false, outcome: "refused", why: AWORDS.seat(shown) }), true;
    const r = await daemon.post("/api/queue/create", askRow({ hostId: mach.id, seat, actor, text, actedBy, card }));
    // A timeout or a 5xx after sending may have been recorded: never "sent".
    if (!r || r.status === 0 || r.status === undefined || r.status >= 500) return json(200, { ok: false, outcome: "unknown", why: AWORDS.unknown }), true;
    if (r.status >= 400) return json(r.status === 403 ? 403 : 400, { ok: false, outcome: "refused", why: AWORDS.refused }), true;
    const id = typeof r.body?.qitemId === "string" ? r.body.qitemId : typeof r.body?.qitem?.qitemId === "string" ? r.body.qitem.qitemId : null;
    // The row carries who it went as, and who typed it when that's someone else (its acted-by tag); this host's log keeps it too.
    if (actedBy) log(`studio-ui ask: ${id ?? "a request"} to ${seat} on ${mach.id} sent as ${actor}, typed by ${actedBy}`);
    return json(200, { ok: true, outcome: "sent", ...(id ? { id } : {}) }), true;
  };

  // A card's thread: that machine's Ask rows tagged with the card, oldest first, through home's Core read-through (the list machinequeue
  // reads). Read only; anyone admitted sees the same thread. An older home Core without the read-through says so.
  async function thread(req, mid, { viewer, daemon, json }) {
    if (req.method !== "GET") return json(405, { ok: false, why: "Read only." });
    let card = ""; try { card = new URL(req.url ?? "/", "http://x").searchParams.get("card") ?? ""; } catch { card = ""; }
    if (!CARD_ID.test(card)) return json(400, { ok: false, why: "Which card?" });
    if (!HOST_ID.test(mid)) return json(404, { ok: false, why: AWORDS.machine });
    const get = (x) => daemon.get(x);
    const list = await machines.machines(get).catch(() => ({ machines: [] }));
    const mach = (list.machines ?? []).find((x) => x.id === mid);
    if (!mach) return json(404, { ok: false, why: AWORDS.machine });
    const enc = encodeURIComponent;
    const r = await daemon.get(`/api/queue/list?tag=${enc(cardTag(card))}&tag=${enc(ASK_TAG)}&limit=${THREAD_MAX}&host=${enc(mach.id)}`).catch(() => null);
    if (r?.status === 403 && r?.body?.error === "read_through_path_not_allowed") return json(200, { ok: true, state: "older", lines: [] });
    const rows = Array.isArray(r?.body) ? r.body : Array.isArray(r?.body?.items) ? r.body.items : null;
    if (r?.status !== 200 || !rows) return json(200, { ok: true, state: "unreadable", lines: [] });
    const actor = actorOf(viewer), me = actedByOf(viewer, actor) ?? actor;
    // Who asked, as people know them: a person's id as their People name; an acted-by e-mail as written; never a bare id (null: the page
    // says "A teammate").
    const names = new Map((Array.isArray(viewer?.people) ? viewer.people : []).filter((p) => typeof p?.id === "string" && p.id)
      .map((p) => [p.id, typeof p.name === "string" && p.name.trim() ? p.name.trim() : null]));
    const shownBy = (/** @type {string | null} */ by) => !by ? null : by.endsWith("@external") ? names.get(by.slice(0, -"@external".length)) ?? null
      : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(by) ? by : null;
    const lines = foldHandoffs(rows.filter((x) => Array.isArray(x?.tags) && x.tags.includes(cardTag(card))).map((x) => threadLine(x, actor, me))
      .sort((a, b) => a.at.localeCompare(b.at))).slice(-THREAD_MAX).map((l) => ({ ...l, by: shownBy(l.by) }));
    return json(200, { ok: true, state: "fresh", lines });
  }
}

export default createMachineAsk();
