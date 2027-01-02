// Needs you: the place server (/api/places/needs/*).
// Core decides what waits on the person (needs-me: /api/attention) and records every answer (mission-control). Studio keeps only the
// person's Later / Withdrawn and the interim references. Every action re-checks the person here and reports what was observed.
import { DOOR_SOMEONE } from "./lib/door-someone.mjs";
import crypto from "node:crypto";
import { requestContext, normalize, storeFor, agentsOf, personAddress } from "./lib/context.mjs";
import { allocate, reserve, REF, classify, recordedViaSlack, systemRow, itemKey, idForRef, OPEN, addressIdentity, OPENRIG_SENDER, heldPerson, heldReplyOf } from "./lib/items.mjs";
import { heldWords } from "../../web/kit/agent-state.mjs";
import { projectDirOf } from "./work.mjs";
import { resolveFileReference } from "../file-reference.mjs";
import nodePath from "node:path";
import { windowOf } from "./lib/window.mjs";
import machinesPlace, { UNNAMED_MACHINE } from "./machines.mjs";
import { askedAlready, signinAskFolded } from "./recovery.mjs";
import { answerOfRow, askCopies, mailsOf, seatCopies } from "./needs-notify.mjs";
import { coversOf, fieldsOf, LIMITS as WS_LIMITS, SEAT as WS_SEAT } from "./lib/workstreams.mjs";
import { keptOn, readStreams, publishStreams } from "./lib/press-streams.mjs";
import { pressDir } from "./lib/press.mjs";
import { refreshPressFrom, machineNameOf } from "./lib/press-from.mjs";

const ID = /^[A-Za-z0-9][\w.:-]{2,160}$/;
const OP = /^[A-Za-z0-9_-]{8,80}$/;
/** Core's address for a registered person (<entityId>@external). */
const PERSON_ADDR = /^[A-Za-z0-9][\w.-]{0,120}@external$/;
/** The person a queue address is, or null when it isn't one: <id>@external, named from the host's people list (the same for every viewer).
 *  @param {any} c @param {unknown} addr @returns {any} */
const personAt = (c, addr) => {
  if (typeof addr !== "string" || !addr || !PERSON_ADDR.test(addr)) return null;
  const id = addr.slice(0, -"@external".length), p = (c.who?.people ?? []).find((/** @type {any} */ x) => x?.id === id);
  const name = typeof p?.name === "string" && p.name && p.name !== id ? p.name : id === c.person?.entityId && !c.person?.unattributed ? c.person.name ?? null : null;
  return { entityId: id, name };
};
/** The person this Studio emailed about a card (needs-notify.mjs's record), whoever it was, or null. @param {any} cfg @param {string} id */
const mailedTo = (cfg, id) => { const r = storeFor(cfg).read("notify"), x = r.ok ? r.data?.cards?.[id] : null; return x?.sent && typeof x.person === "string" && x.person ? x.person : null; };
/** Whose an item is (routing, never a permission): { id, name, address } on the item, for the page's "For <name>" and for a write on it
 *  by someone with no person of their own. @param {any} it @param {any} p */
const forOf = (it, p) => { if (it && p?.entityId) it.for = { id: p.entityId, name: p.name || p.entityId, address: personAddress(p) }; return it; };
// Multi-machine: a machine home's Core steers, by its registry id (Core's own id rule). 'local' is home itself.
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const OPEN_STATES = ["pending", "in-progress", "blocked"];
/** Whether a done row (by daemon, id and update time) is one of History's own cards, as last worked out: the count's cache. */
const decidedKnown = new Map();
const DECIDED_KEEP = 4000;
/** History's own cards, the one rule its list and its sidebar count both use: the done rows addressed to the person that carry a decision.
 *  That's an answer Core recorded (a click, words, a relay), a delegated decision, or, for a box card this Studio copied to the network the
 *  "seat" way (an older Core) that closed with none recorded (an agent here closed it first, say), the person's
 *  answer on Core's own row for that copy (answerOfRow), said as given on the network and naming no one. A row merely closed without an
 *  answer (a task closed "Signed in.") is in neither. Core's list omits answers[], so rows are read in full, at most HISTORY_MAX, eight at a
 *  time; for the count, only rows whose verdict isn't known since they last changed. -> { items, count, recordedUnread }
 *  @param {any} c @param {any} daemon @param {any} cfg @param {any[]} rows @param {boolean} countOnly */
async function ownDecided(c, daemon, cfg, rows, countOnly) {
  const me = personAddress(c.person);
  const keyOf = (/** @type {any} */ r) => [cfg?.daemon, c.daemonId, r?.qitemId, r?.tsUpdated].map((x) => x ?? "").join("\n");
  const selected = rows.slice(0, HISTORY_MAX).filter((r) => r?.humanIntent !== "update");
  const toRead = countOnly ? selected.filter((r) => !decidedKnown.has(keyOf(r))) : selected;
  /** @type {any[]} */ const items = [];
  let next = 0, recordedUnread = 0;
  const copies = seatCopies(cfg);   // the mirror's record, read once for the pass
  const decided = (/** @type {any} */ i) => i && (i.ask?.recorded || i.delegatedDecision || (i.ask?.answers && Object.keys(i.ask.answers).length));
  await Promise.all(Array.from({ length: Math.min(8, toRead.length) }, async () => {
    for (;;) {
      const at = next++; if (at >= toRead.length) return;
      const row = toRead[at];
      if (!ID.test(row?.qitemId ?? "")) { recordedUnread++; continue; }
      let detail = Array.isArray(row.answers) ? row : null, unread = false;
      if (!detail) {
        let one; try { one = await daemon(`/api/queue/${encodeURIComponent(row.qitemId)}`); } catch { /* partial read below */ }
        if (one?.status === 200 && one.body?.qitemId === row.qitemId) { if (one.body.state === "done" && one.body.destinationSession === me) detail = one.body; }
        else { recordedUnread++; unread = true; detail = row; }   // known choices kept if a detail read fails
      }
      if (!detail) { decidedKnown.set(keyOf(row), false); continue; }
      let it = await viewedItem(c, daemon, detail), waiting = false;
      if (it && !decided(it) && !unread) {
        const req = copies.get(row.qitemId);
        let copy = null; if (req) { try { copy = await daemon(`/api/queue/${encodeURIComponent(req)}`); } catch { copy = null; } }
        const shown = copy?.status === 200 && copy.body?.qitemId === req ? copy.body : null;
        // A copy that couldn't be read is an answer not known yet, said as unread (History offers Check again), never "nothing decided".
        if (req && !shown) recordedUnread++;
        const words = shown ? answerOfRow(shown) : "";
        if (words) it = { ...it, ask: { ...it.ask, recorded: { text: words, at: typeof shown.tsUpdated === "string" ? shown.tsUpdated : null, by: null, provenance: null, reply: null, via: "network" } } };
        // Its copy still open (or unread): the answer can land there without this card changing, so its verdict isn't kept.
        else if (req && (!shown || shown.state !== "done")) waiting = true;
      }
      const yes = !!decided(it);
      if (!unread && !waiting) { decidedKnown.delete(keyOf(row)); decidedKnown.set(keyOf(row), yes); if (decidedKnown.size > DECIDED_KEEP) decidedKnown.delete(decidedKnown.keys().next().value); }
      if (yes) items.push({ ...it, stream: c.stream(it.workstream) });
    }
  }));
  // Rows read in this pass, and (for the count) the rest from what's known.
  // A decision read in this pass counts whether or not its verdict could be kept (a failed detail read keeps the listed row's choices).
  const count = countOnly ? items.length + selected.filter((r) => !toRead.includes(r) && decidedKnown.get(keyOf(r)) === true).length : items.length;
  // The read keeps Core's order (newest first), as the list showed it.
  const order = new Map(selected.map((r, i) => [r.qitemId, i]));
  items.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return { items, count, recordedUnread };
}
/** The most answered cards History reads (and counts) in its window; past it, the count reads "200+". */
export const HISTORY_MAX = 200;
// A machine is said by its name, never its raw id : unnamed ones are counted ("One of your machines", "2 of your
// machines", "Research team and 1 other machine"), and a sentence about one says "That machine".
// Named machines read as a list ("A and B", "A, B and C"), as the not-connected line names them; "A, B couldn't" read as a slip.
const andList = (/** @type {string[]} */ l) => l.length <= 1 ? l.join("") : `${l.slice(0, -1).join(", ")} and ${l[l.length - 1]}`;
const downWho = (names, unnamed) => !unnamed ? andList(names) : !names.length ? (unnamed === 1 ? "One of your machines" : `${unnamed} of your machines`)
  : `${names.join(", ")} and ${unnamed} other ${unnamed === 1 ? "machine" : "machines"}`;
export const MACHINES_WORDS = { down: (names, unnamed = 0) => `${downWho(names, unnamed)} couldn't be checked just now, so ${names.length + unnamed === 1 ? "its" : "their"} questions for you may be missing. Check again in a moment.`,
  unread: "Your other machines couldn't be checked just now, so their questions for you may be missing. Check again in a moment.",
  // The Agents words ('That machine isn't connected to your Studio.'), for a write home's Core couldn't route.
  gone: (m) => `${m ?? "That machine"} isn't connected to your Studio, so nothing was sent.`,
  tookIt: (m) => `${m ?? "That machine"} didn't take it, so nothing changed there.`,
  // Core there answered answer_not_recorded: most often it doesn't know the person who answered (a collaborator never added there).
  notRecorded: (m) => `${m ?? "That machine"} didn't record your answer. Usually that's because it doesn't know you as a person yet: whoever runs it can add you there with the same id you use here.`,
  key: (m) => `${m ?? "That machine"} didn't accept your Studio's key, so nothing was sent. Ask your lead to check that machine's connection.` };

/** Another machine's row's revision. Core serves a decision's revision only on that row's own read (GET /api/queue/<id>) and in
 *  /api/attention, neither of which crosses machines; the aggregate's rows carry none (seen on Core 0.7.21). So Studio takes Core's when a
 *  row carries it, and otherwise its own, over what the person sees and answers: the body, the ask's kind and questions, the state, whom
 *  it's for, what it's blocked on, and when it last changed. An answer is refused when that changed since the page drew it; with no Core
 *  revision, Core can't check one, so the answer goes without expectedRevision after that fresh check (a sub-second window remains). */
export const remoteRevision = (row) => typeof row?.decisionRevision === "string" && row.decisionRevision ? row.decisionRevision
  // The card's title is part of what the person read. Core 0.7.21's `rig queue update --summary` changes it
  // without moving tsUpdated, so without it a reworded ask matched the old card's revision.
  : "s1:" + crypto.createHash("sha256").update(JSON.stringify([row?.body ?? null, row?.humanIntent ?? null, row?.humanQuestions ?? null, row?.state ?? null,
    row?.destinationSession ?? null, row?.blockedOn ?? null, row?.tsUpdated ?? null, row?.summary ?? null])).digest("hex").slice(0, 32);
const studioRevision = (rev) => typeof rev === "string" && rev.startsWith("s1:");

/** The machine a write names: null for home, else a registry id; anything else isn't a machine. */
const machineIn = (body) => body?.machine === undefined || body?.machine === null ? { ok: true, machine: null }
  : typeof body.machine === "string" && HOST_ID.test(body.machine) && body.machine !== "local" ? { ok: true, machine: body.machine } : { ok: false };

/** Core's aggregate read, with the Machines place's mark from just before it (from), so a machine linked or forgotten while it was on its
 *  way isn't taken to have answered (machines.mjs noteAnswered). */
const readAggregate = async (daemon) => {
  const from = machinesPlace.mark?.();
  return { ...(await daemon("/api/queue/attention-aggregate").catch(() => ({ status: 0, body: null }))), from };
};
/** The team's open asks on home's OTHER machines: Core's /api/queue/attention-aggregate fans out daemon-side to each machine
 *  home subscribes to (feed-host subscriptions, set when a machine is added) and stamps each row with its hostId. Rows addressed to a person
 *  (<entityId>@external on that machine), or an agent's row parked on one, still open; each is read as the person it's for, carries its
 *  machine, and an answer goes back with it (mission-control's hostId forward). A Core without the route (404) has no other machines to
 *  show; a failed read or machine is said. */
export async function remoteAsks(c, daemon, agg = null) {
  // An action that already read the aggregate passes it in, so it isn't read twice. Core gives every machine up
  // to 5 s there, so one machine that doesn't answer (a laptop asleep on the tailnet) made each read 5 s.
  agg ??= await readAggregate(daemon);
  // covered: the other machines the aggregate asked (Core lists each machine home subscribes to in `hosts`, answered or not); a paired
  // machine missing from it isn't asked at all, so its teams' questions never reach this Studio. null when the read failed (not known).
  if (agg.status === 404) return { known: true, items: [], note: null, down: [], off: [], covered: [] };
  if (agg.status !== 200 || !Array.isArray(agg.body?.items)) return { known: false, items: [], note: MACHINES_WORDS.unread, down: [], off: [], covered: null };
  // A subscription Core still reads for a machine its registry no longer holds (Forget on a Studio that left the subscription on) isn't a
  // paired machine: nothing of its can be missing, so it's neither asked nor down. Unknown (no good list yet), or a machine only an older
  // read leaves out (linked since): counted, as before.
  const aggIds = (Array.isArray(agg.body.hosts) ? agg.body.hosts : []).map((h) => h?.hostId).filter((id) => typeof id === "string" && HOST_ID.test(id));
  const registered = machinesPlace.registered?.(daemon, aggIds) ?? null;
  const hostsRead = (Array.isArray(agg.body.hosts) ? agg.body.hosts : []).filter((h) => h && typeof h.hostId === "string" && h.hostId !== "local"
    && (h.status === "ok" || !registered || registered.has(h.hostId)));
  const covered = hostsRead.filter((h) => HOST_ID.test(h.hostId)).map((h) => h.hostId).slice(0, 100);
  const unanswered = hostsRead.filter((h) => h.status !== "ok").map((h) => h.hostId.slice(0, 64));
  // Each machine that answered is written down (machines.mjs), so one that stops answering later is told from one never heard from.
  const answeredNow = covered.filter((id) => !unanswered.includes(id));
  if (answeredNow.length) machinesPlace.noteAnswered?.(answeredNow, agg.from);
  // A paired machine that isn't connected (never yet, or not for a day: machines.mjs notConnected) has nothing unread that we know of:
  // it's named once as not connected (off), and the count no longer waits on it. Only a machine that should answer and didn't is "couldn't
  // be checked", the 'n+' and '?' it makes.
  const notConnected = unanswered.length ? (machinesPlace.notConnected?.(daemon) ?? new Map()) : new Map();
  const downIds = unanswered.filter((id) => !notConnected.has(id));
  // A machine reads by its person-facing name (the order job's 'name <label>' note: 'm-<workspace id>' isn't a name), from
  // the Machines place's last good list, never waiting on a fresh one. Only when there's another machine to name; the id stays the key.
  const named = agg.body.items.some((r) => r && typeof r.hostId === "string" && r.hostId !== "local") || unanswered.length;
  const names = named ? machinesPlace.names(daemon) : new Map();   // never waits (home's list read probes every machine)
  const nameOf = (/** @type {string} */ id) => names.get(id) ?? UNNAMED_MACHINE;
  const downNamed = downIds.filter((id) => names.has(id)).map((id) => names.get(id)), downUnnamed = downIds.length - downNamed.length;
  const items = [];
  const personal = (/** @type {unknown} */ a) => typeof a === "string" && (PERSON_ADDR.test(a) || a === UNATTRIBUTED);
  for (const row of agg.body.items) {
    if (!row || typeof row.hostId !== "string" || row.hostId === "local" || !HOST_ID.test(row.hostId)) continue;
    // Each person's asks there, and an agent's row there parked on a person (blocked on them: Core's attention list carries both).
    const to = personal(row.destinationSession) ? row.destinationSession
      : row.state === "blocked" && personal(row.blockedOn) && typeof row.destinationSession === "string" ? row.blockedOn : null;
    if (!to || !OPEN_STATES.includes(row.state) || !ID.test(row.qitemId ?? "") || systemRow(row)) continue;
    const p = personAt(c, to), it = c.as(p).item(row); if (!it) continue;
    forOf(it, p);
    // The 'holds up' count is home-only for now (it would take a read on that machine per asker on every list).
    // Home's roster doesn't know another machine's agents, so its seat reads as its name, as home's own agents do.
    if (it.from?.kind === "unknown" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(it.from.address ?? "")) it.from = { ...it.from, kind: "agent", name: it.from.address.split("@")[0] };
    if (it.assignee?.kind === "unknown" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(it.assignee.address ?? "")) it.assignee = { ...it.assignee, kind: "agent", name: it.assignee.address.split("@")[0] };
    Object.assign(it, { machine: row.hostId, machineName: nameOf(row.hostId), revision: remoteRevision(row), holdsUp: 0, holdsUpBounded: false, asker: null, parked: to !== row.destinationSession, stream: c.stream(it.workstream) });
    items.push(it);
  }
  // A machine that answered keeps its asks; one that's down now shows its last good asks for KEPT_ASKS_MS, marked with when they were read
  // (asOf), so one missed read doesn't drop them from the count (the badge fell from 22 to "5+" while one machine was
  // down; Work keeps a down machine's list the same way). Its note still says it couldn't be read; an answer goes to it and says so.
  const now = Date.now();
  // Any person's entry past its window goes on every read, so one who never comes back leaves nothing behind.
  for (const [key, k] of keptAsks) if (now - k.at > KEPT_ASKS_MS) keptAsks.delete(key);
  // Kept per Studio and machine: everyone here reads the same team list.
  const kk = (/** @type {string} */ id) => `${c.daemonId ?? ""}|${id}`;
  for (const id of covered) if (!unanswered.includes(id)) keptAsks.set(kk(id), { at: now, items: items.filter((it) => it.machine === id) });
  for (const id of unanswered) {
    const k = keptAsks.get(kk(id));
    if (k && now - k.at <= KEPT_ASKS_MS) for (const it of k.items) items.push({ ...it, asOf: new Date(k.at).toISOString() });
    else keptAsks.delete(kk(id));
  }
  const down = [...downNamed, ...Array(downUnnamed).fill(UNNAMED_MACHINE)];
  // Its id too: a card looked up there wasn't read, so the page says it couldn't be checked rather than that it isn't waiting.
  const off = unanswered.filter((id) => notConnected.has(id)).map((id) => ({ id, name: names.get(id) ?? null, since: notConnected.get(id)?.since ?? null }));
  return { known: true, items, note: down.length ? MACHINES_WORDS.down(downNamed, downUnnamed) : null, down, off, covered };
}
/** Each other machine's last good asks, by Studio and host id, for KEPT_ASKS_MS (the same window Work keeps a machine's list). */
const keptAsks = new Map();
export const KEPT_ASKS_MS = 10 * 60_000;
export const forgetKeptAsks = () => keptAsks.clear();
/** How many entries are kept (tests). */
export const keptAsksSize = () => keptAsks.size;
const STREAM = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LIST_MAX = 1000, PARKED_MAX = 200;

// A team's question to the person in their own
// coding-agent conversation is also a Needs you card, answered in either place, settled once. Core marks it askedIn "conversation", its
// recipient null (it's for whoever owns this OpenRig: "for you"), its asker the seat that asked. Its row is addressed to the conversation,
// whose id never reaches the page: the item's assignee is "you" with no address. answerAs: Core's actor for an answer here (the view
// person); a seat's permission prompt sent there has none and is answered in its terminal (inTerminal).
const UNATTRIBUTED = "human@host";   // Core's person at the terminal, unattributed: on a local Studio, "you"
/** How long a new permission prompt waits before the badge counts it: long enough for a standing rule to answer it. */
export const PERMISSION_SETTLE_MS = 20_000;
/** A pick that reached a seat's permission prompt after it ended (Core's prompt_ended). The page draws "answer in its terminal" as a link. */
export const promptEndedWhy = (/** @type {string} */ agent) => `Couldn't answer from here: ${agent}'s prompt moved on. If it's still waiting, answer in its terminal.`;
/** Words that aren't one of a permission prompt's options or a plain yes or no, refused by an OpenRig older than this Studio (Core's
 *  words_need_judging; a current Core takes them and sends them to the agent the person was talking to). */
export const wordsNeedJudgingWhy = (/** @type {string} */ agent) => `Your words weren't sent. ${agent} runs an older OpenRig that takes only one of the listed options, or a plain yes or no, from here. Pick one, or tell ${agent} in its own chat.`;
/** Where and when Core says a conversation question was answered (its `answered`, or a second answer's 409), for the page: never the
 *  conversation's address (its `by` when answered there). @param {any} x @param {any} who */
export function answeredOf(x, who) {
  if (!x || typeof x !== "object") return null;
  const place = ["conversation", "studio", "elsewhere"].includes(x.place) ? x.place : "elsewhere";
  const raw = typeof x.by === "string" ? x.by : "";
  // Core's unattributed person at the terminal is "you" on a local Studio; on a request that isn't this computer's local route it may be
  // someone else, so it's said as the terminal (Core can't name them; Studio's word).
  const by = place === "conversation" || !raw ? null : raw === UNATTRIBUTED ? (who?.door ? { kind: "terminal", address: "" } : { kind: "you", address: "" }) : classify(raw, who);
  // door: off the local route, an answer given in the owner's conversation isn't the viewer's own ("Answered in the conversation with …").
  // A seat's permission prompt answered from the card says whose answer it was (Core's answeredAs): the person's own, an agent passing it on
  // (relayed, unconfirmed), or an agent's judgment of the person's words. The deciding agent is named unless it's the conversation itself.
  // "words": the person's own words from the card, sent to the agent they were talking to, which hasn't decided yet.
  const as = ["person", "relayed", "agent", "words"].includes(x.answeredAs) ? x.answeredAs : null;
  const decider = as && as !== "person" && as !== "words" && raw && raw !== UNATTRIBUTED ? classify(raw, who) : null;
  const text = (/** @type {unknown} */ v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 1000) : null);
  return { place, at: typeof x.at === "string" && x.at ? x.at : null, words: typeof x.words === "string" ? x.words : null,
    by: by && by.kind !== "conversation" ? by : null, ...(who?.door ? { door: true } : {}),
    ...(as ? { answeredAs: as } : {}), ...(decider && (decider.kind === "agent" || decider.kind === "unknown") ? { decider } : {}),
    ...(text(x.said) ? { said: text(x.said) } : {}), ...(text(x.reported) ? { reported: text(x.reported) } : {}),
    // The person's words whose prompt then ended before any agent decided on them (Core's ended: why, answered_in_terminal, say).
    ...(as === "words" && typeof x.ended === "string" && /^[a-z_]{1,64}$/.test(x.ended) ? { ended: x.ended } : {}) };
}
/** A conversation question's row (c.item) as the person's card. a: Core's attention item for it (asker, answer, answered); the row's
 *  source is the asker when Core's isn't there. @param {any} it @param {any} a @param {any} who @param {any} [row] */
export function asConversationAsk(it, a, who, row = null) {
  if (!it) return it;
  it.askedIn = "conversation";
  it.assignee = { kind: "you", address: "" };
  delete it.answeredFor;   // the conversation is the row's addressee; the person isn't answering for anyone else
  // Core may record an answer given there as by the conversation: its id never reaches the page; the rest is kept.
  for (const r of [it.ask?.recorded, it.delegatedDecision]) if (r?.by?.kind === "conversation") r.by = null;
  if (it.open) it.stateWords = "Waiting on you";
  const asker = typeof a?.asker === "string" && a.asker ? a.asker : typeof row?.sourceSession === "string" && row.sourceSession ? row.sourceSession : null;
  if (asker) it.asker = classify(asker, who);
  const as = a?.answer?.verb === "answer" && typeof a.answer.actorSession === "string" && a.answer.actorSession ? a.answer.actorSession : null;
  it.answerAs = as;
  it.inTerminal = !!it.open && !as;
  const answered = a?.answered ? answeredOf(a.answered, who) : null;
  if (answered) it.answeredIn = answered;
  return it;
}
/** Core's item for one queue row, opened by id (its detail): null when Core has none for it, undefined when it couldn't be read. */
async function openedAttention(c, daemon, id) {
  // An item opened by id is shown whatever the view (Core), so nobody viewed reads it as well.
  const r = await daemon(`/api/attention?${new URLSearchParams({ ...(c.person ? { view: c.person.entityId } : {}), kind: "action", item: `queue:${id}` })}`).catch(() => null);
  if (r?.status !== 200) return undefined;
  const a = r.body?.detail?.item;
  return a && a.id === `queue:${id}` ? a : null;
}
/** The person's own conversations, as Needs you met them (their addresses, kept in this Studio's store, never shown), so History can read
 *  the questions answered there. One write when a new one appears, or a day after the last. */
const CONV_KEEP = 10, CONV_SEEN_MS = 86_400_000;
async function rememberConversations(c, addresses) {
  if (!addresses?.length || !c.store?.writable) return;
  const r = c.store.read?.("attention"), had = r?.ok ? r.data?.conversations ?? {} : {}, now = Date.now();
  if (addresses.every((a) => now - Date.parse(had[a] ?? "") < CONV_SEEN_MS)) return;
  await c.store.update("attention", (d) => {
    const at = new Date(now).toISOString();
    const all = Object.entries({ ...(d.conversations ?? {}), ...Object.fromEntries(addresses.map((a) => [a, at])) })
      .sort((x, y) => String(y[1]).localeCompare(String(x[1]))).slice(0, CONV_KEEP);
    return { data: { ...d, conversations: Object.fromEntries(all) }, result: null };
  }).catch(() => null);
}
/** History's questions answered from the person's conversations: each conversation's closed decisions (newest 50 in the window), and
 *  where, when and how each was answered from Core's own item (opened by id), read once each (a closed one doesn't change), at most
 *  CONV_READS a time. Ended without an answer (withdrawn, expired): not here. */
const CONV_LISTS = 5, CONV_LIST = 50, CONV_READS = 10;
const convOpened = new Map();   // `${dataDir}\n${daemon}\n${daemonId}\n${id}` -> Core's closed item, or null (not a conversation question)
async function conversationHistory(c, daemon, cfg, since) {
  const fromCore = await answeredByCore(c, daemon, cfg, since);
  if (fromCore) return fromCore;
  const out = { items: /** @type {any[]} */ ([]), unread: false, bounded: false };
  const r = c.store?.read?.("attention");
  const addrs = (r?.ok && r.data?.conversations && typeof r.data.conversations === "object" ? Object.entries(r.data.conversations) : [])
    .filter(([a]) => typeof a === "string" && a).sort((x, y) => String(y[1]).localeCompare(String(x[1]))).slice(0, CONV_LISTS).map(([a]) => a);
  const rows = [];
  for (const addr of addrs) {
    const l = await daemon(`/api/queue/list?${new URLSearchParams({ destinationSession: addr, state: "done", sort: "updated", limit: String(CONV_LIST), ...since })}`).catch(() => null);
    if (l?.status !== 200 || !Array.isArray(l.body)) { out.unread = true; continue; }
    if (l.body.length >= CONV_LIST) out.bounded = true;
    rows.push(...l.body.filter((x) => x?.humanIntent === "decision" && x.destinationSession === addr && x.state === "done" && ID.test(x.qitemId ?? "")));
  }
  const key = (id) => [cfg?.dataDir, cfg?.daemon, c.daemonId, id].map((x) => x ?? "").join("\n");
  const toRead = rows.filter((x) => !convOpened.has(key(x.qitemId)));
  if (toRead.length > CONV_READS) out.bounded = true;
  let k = 0;
  const reading = toRead.slice(0, CONV_READS);
  await Promise.all(Array.from({ length: Math.min(4, reading.length) }, async () => {
    for (;;) {
      const row = reading[k++]; if (!row) return;
      const a = await openedAttention(c, daemon, row.qitemId);
      if (a === undefined) { out.unread = true; continue; }
      convOpened.set(key(row.qitemId), a?.askedIn === "conversation" && a.answered ? a : null);
      if (convOpened.size > FOLLOW_KEEP) convOpened.delete(convOpened.keys().next().value);
    }
  }));
  for (const row of rows) {
    const a = convOpened.get(key(row.qitemId)); if (!a) continue;
    const it = asConversationAsk(c.item(row), a, c.who, row); if (!it?.answeredIn) continue;
    out.items.push({ ...it, readOnly: true, stream: c.stream(it.workstream) });
  }
  return out;
}
/** History from Core's own list (its answered=conversation read): the team's conversation questions that were answered, each with
 *  answered {place, by, at, words}, in one read. null when no item carries answered (an older Core ignores the parameter, or nothing was
 *  answered yet): the remembered conversations' lists above stand in. Each one's row is read once by id (a closed row doesn't change), the
 *  newest CORE_ANSWERED a view. */
const CORE_ANSWERED = 20;
const convRows = new Map();   // `${dataDir}\n${daemon}\n${daemonId}\n${id}` -> its closed queue row
async function answeredByCore(c, daemon, cfg, since) {
  const l = await daemon(`/api/attention?${new URLSearchParams({ view: c.person.entityId, kind: "action", answered: "conversation" })}`).catch(() => null);
  const list = l?.status === 200 && Array.isArray(l.body?.items) ? l.body.items : [];
  const all = list.filter((a) => a?.askedIn === "conversation" && a.answered && typeof a.answered === "object" && typeof a.id === "string" && ID.test(a.id.replace(/^queue:/, "")));
  if (!all.length) return null;
  const out = { items: /** @type {any[]} */ ([]), unread: false, bounded: false };
  const atOf = (a) => (typeof a.answered.at === "string" ? a.answered.at : "");
  const inWindow = all.filter((a) => !since.updatedSince || atOf(a) >= since.updatedSince).sort((x, y) => atOf(y).localeCompare(atOf(x)));
  if (inWindow.length > CORE_ANSWERED) out.bounded = true;
  const shown = inWindow.slice(0, CORE_ANSWERED);
  const key = (id) => [cfg?.dataDir, cfg?.daemon, c.daemonId, id].map((x) => x ?? "").join("\n");
  let k = 0;
  const reading = shown.map((a) => a.id.replace(/^queue:/, "")).filter((id) => !convRows.has(key(id)));
  await Promise.all(Array.from({ length: Math.min(4, reading.length) }, async () => {
    for (;;) {
      const id = reading[k++]; if (!id) return;
      const one = await daemon(`/api/queue/${encodeURIComponent(id)}`).catch(() => null);
      if (one?.status !== 200 || one.body?.qitemId !== id) { out.unread = true; continue; }
      if (["pending", "in-progress"].includes(one.body.state)) continue;   // not closed yet in the row: read again next time
      convRows.set(key(id), one.body);
      if (convRows.size > FOLLOW_KEEP) convRows.delete(convRows.keys().next().value);
    }
  }));
  for (const a of shown) {
    const row = convRows.get(key(a.id.replace(/^queue:/, ""))); if (!row) continue;
    const it = asConversationAsk(c.item(row), a, c.who, row); if (!it?.answeredIn) continue;
    out.items.push({ ...it, readOnly: true, stream: c.stream(it.workstream) });
  }
  return out;
}
/** Core closes a human UPDATE as soon as its Slack notice posts, so FYI (open items
 *  only) never showed it. FYI also lists the person's human updates from the last UPDATE_DAYS until they Acknowledge or Hide them; that's
 *  recorded here ('update:<id>' beside Later/Withdrawn), and Core's row stays closed. Quiet: no badge, no count, no reply owed. */
const UPDATE = "update:", UPDATE_DAYS = 7, UPDATE_POOL = 200, UPDATE_MAX = 50;
const WD_MAX = 50;   // closed withdrawn asks listed from Studio's record, newest first

/** Needs you at once (a first Needs read can take several seconds, and older Cores ignore kind=action). The served pattern, one per
 *  Studio (the team's list is the same for everyone; each view takes its own layers and labels from it at answer time), for the OPEN
 *  waiting read only (never history; Decided and Withdrawn read their window live):
 *  - every view starts or joins ONE live read; when it answers within GRACE_MS it is the answer;
 *  - when it doesn't, the last good read (up to STALE_MS old) answers, marked servedFrom (its read time) with refresh 'running', or
 *    'failed' when the newest attempt failed, and the live read finishes behind it; with none (or an older one) the caller waits;
 *  - while Needs you, Home or the badge was viewed in the last WARM_FOR_MS, it's refreshed every WARM_EVERY_MS (skipped when a read
 *    finished within FRESH_MS);
 *  - after that (a first visit after a long idle took nearly 9 s, a warm one half a second),
 *    while it was viewed in the last IDLE_FOR_MS, it's refreshed every IDLE_EVERY_MS, below STALE_MS so a served read never expires, and the
 *    daemon's agents (the request context's cold part) are refreshed on the same tick; any idle read waits IDLE_EVERY_MS. Then nothing
 *    runs. Only real views renew it (the timer's own reads don't), and a served read is still marked, never definite;
 *  - an answer or a Later/Withdraw drops it (and any read already running), so a decided item never comes back from the cache. */
export const RECOVERY_GRACE_MS = 400;   // how long Needs you waits for a cold team-recovery read before answering with the kept one
const RECOVERY_LATE = Symbol("recovery-late");
export const NEEDS_GRACE_MS = 500, NEEDS_FRESH_MS = 15_000, NEEDS_STALE_MS = 600_000, NEEDS_WARM_EVERY_MS = 60_000, NEEDS_WARM_FOR_MS = 600_000;
export const NEEDS_IDLE_EVERY_MS = 300_000, NEEDS_IDLE_FOR_MS = 86_400_000;
export const needsClock = {
  now: () => Date.now(),
  wait: (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }),
  schedule: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return () => clearInterval(t); },
};
const kept = new Map();   // key -> { good: { at, w, ms } | null, lastFailed, inflight, gen, viewedAt, stop, last: { c, daemon } | null }
const keyOf = (c, cfg) => [cfg?.dataDir, cfg?.daemon, c.daemonId].map((x) => x ?? "").join("\n");   // one Studio and daemon: the team's list
export function _resetNeedsCache() { for (const e of kept.values()) e.stop?.(); kept.clear(); noted.clear(); followed.clear(); stillOpen.clear(); convOpened.clear(); convRows.clear(); decidedKnown.clear(); }
// Most of a person's answer rows answer their OWN asks, and on a busy Core those sit outside Decided's
// newest 50, so every Decided read spent its 20 item reads on them (on one real Core: 31 such asks, 0 kept). A DONE ask's facts are
// kept for an hour (viewer-free: the row as Core gave it), so each is read about once an hour and the 20 reads reach further back.
const followed = new Map();   // `${dataDir}\n${daemon}\n${daemonId}\n${askId}` -> { at, row }
const FOLLOW_TTL = 3_600_000, FOLLOW_KEEP = 5000, FOLLOW_READS = 20;
/** When a History read last checked an ask it couldn't settle (still open, or unreadable), by daemon and id: the next reads take the
 *  never-checked asks first, then the longest unchecked. An ask read done is kept an hour (followed) and its check time dropped, so once
 *  that hour is over it sorts as never checked again, in its old place: with more than FOLLOW_READS such asks and visits over an hour
 *  apart, each visit reads the same first ones, and an ask further down can stay unread. History then says older answers weren't all
 *  read (answeredForBounded), never silent. */
const stillOpen = new Map();   // tests: as after a restart
/** After a write that changes what waits (an answer, Later, Withdraw): nothing read before it is served, and no warm read runs on the old context. */
function forgetWaiting(c, cfg) { const e = kept.get(keyOf(c, cfg)); if (e) { e.good = null; e.lastFailed = false; e.inflight = null; e.last = null; e.gen++; } }
/** Dropping the served read after EVERY write made the next view read Core cold, 4-9 s of "Reading
 *  what's waiting on you…", even for an Acknowledge that changes nothing waiting. A write Studio knows the effect of PATCHES the served read
 *  instead (an answered item leaves; a Later/Withdraw/Bring back changes that item's layer). Any read already running started before the
 *  write, so it's discarded (gen), and the next live read replaces the patched one. With no served read there's nothing to patch. */
function patchWaiting(c, cfg, fn) {
  const e = kept.get(keyOf(c, cfg)); if (!e) return;
  e.gen++; e.inflight = null; e.last = null;
  if (e.good) e.good = { ...e.good, w: { ...e.good.w, items: fn(e.good.w.items) } };
}
function readBehind(e) {
  if (e.inflight) return e.inflight;
  const { c, daemon } = e.last, gen = e.gen, t0 = needsClock.now();
  e.readAt = t0;
  const p = waiting(c, daemon).catch(() => ({ known: false, failed: true, why: "What's waiting on you couldn't be read.", items: [] })).then((w) => {
    const ms = needsClock.now() - t0;
    if (gen === e.gen) {
      // There is one read at a time in this generation. Two completions can have the same clock time.
      e.lastFailed = !w.known && !!w.failed;
      if (w.known) e.good = { at: t0, w, ms };   // as read when the read began: never newer than it is
      else if (!w.failed) e.good = null;   // a definite answer (no person here, an older OpenRig): the old items no longer apply
    }
    return { ...w, readMs: ms };
  }).finally(() => { if (e.inflight === p) e.inflight = null; });
  e.inflight = p;
  return p;
}
function keepWarm(e) {
  if (e.stop || !needsClock.schedule) return;
  e.stop = needsClock.schedule(() => {
    const now = needsClock.now(), quiet = now - e.viewedAt;
    if (quiet > NEEDS_IDLE_FOR_MS || !e.last) { e.stop?.(); e.stop = null; return; }   // nobody's looked for a day (or a write dropped it): stop
    const idle = quiet > NEEDS_WARM_FOR_MS;
    // The agents a first visit's context
    // needs are refreshed on their own clock, on ANY tick (active or idle), once the last refresh is IDLE_EVERY_MS old, so agentsOf's 10 min
    // set never runs out while warming runs. agentsOf answers from its set and reads behind it, so this never waits on the daemon.
    if (e.cfg && now - (e.agentsAt ?? 0) >= NEEDS_IDLE_EVERY_MS) { e.agentsAt = now; agentsOf(e.last.daemon, e.cfg, now).catch(() => {}); }
    // Idle: one read per IDLE_EVERY_MS whatever the last one answered (good, failed or definite), so nothing retries every minute all day.
    if (e.inflight || (idle ? now - (e.readAt ?? 0) < NEEDS_IDLE_EVERY_MS : e.good && now - e.good.at < NEEDS_FRESH_MS)) return;
    readBehind(e).catch(() => {});
  }, NEEDS_WARM_EVERY_MS);
}
/** After a host restart the first Needs visit used to read Core cold. When people viewed Needs you recently is kept in this Studio's store
 *  (attention.recentViewers: id -> when, written at most every RECENT_EVERY_MS per person), so the team's read warmed at start keeps warm
 *  for the day after the last visit. Nothing about what they saw is kept, only that they looked. */
const RECENT_EVERY_MS = 600_000, RECENT_FOR_MS = 86_400_000;
const noted = new Map();
function noteViewer(c, cfg) {
  const id = c.person?.entityId, k = `${keyOf(c, cfg)}\n${id ?? ""}`, now = needsClock.now();
  if (!id || !c.store?.writable || now - (noted.get(k) ?? 0) < RECENT_EVERY_MS) return;
  noted.set(k, now);
  c.store.update("attention", (d) => {
    // The in-memory throttle starts empty after a restart, so the persisted time is checked too (no rewrite within
    // RECENT_EVERY_MS of the last recorded visit, across restarts). { data: null } leaves the store untouched.
    const last = Date.parse(d.recentViewers?.[id] ?? "");
    if (Number.isFinite(last) && now - last < RECENT_EVERY_MS) return { data: null, result: null };
    const seen = Object.entries({ ...(d.recentViewers ?? {}), [id]: new Date(now).toISOString() })
      .filter(([, at]) => now - Date.parse(at) < RECENT_FOR_MS).sort((a, b) => b[1].localeCompare(a[1])).slice(0, 10);
    return { data: { ...d, recentViewers: Object.fromEntries(seen) }, result: null };
  }).catch(() => {});
}
/** When anyone last viewed Needs you here, as saved (recentViewers), or 0. Recorded at most every RECENT_EVERY_MS, so it can be that much early. */
function lastVisit(c) {
  const r = c.store?.read?.("attention"), seen = r?.ok && r.data?.recentViewers && typeof r.data.recentViewers === "object" ? Object.values(r.data.recentViewers) : [];
  return seen.reduce((n, at) => Math.max(n, Number.isFinite(Date.parse(String(at))) ? Date.parse(String(at)) : 0), 0);
}
/** The team's waiting read for Needs you, the badge and Home: { ...waiting, readMs, servedFrom?, refresh? }. Each item is labelled with
 *  its person (`for`); a view takes its own layers and "yours" from it (viewOfTeam). */
export async function servedWaiting(c, daemon, cfg, { note = true } = {}) {
  if (note) noteViewer(c, cfg);
  const k = keyOf(c, cfg);
  let e = kept.get(k);
  if (!e) { e = { good: null, lastFailed: false, inflight: null, gen: 0, viewedAt: 0, stop: null, last: null }; kept.set(k, e); }
  // Only a real view renews the idle window. A startup warm (note:false) keeps the person's saved visit time, so a
  // restart 23 h after the last visit doesn't buy another day of warming. With no saved time, it warms this once and the timer stops.
  if (note) e.viewedAt = needsClock.now();
  else e.viewedAt = Math.max(e.viewedAt, lastVisit(c));
  e.last = { c, daemon }; e.cfg = cfg; e.agentsAt = needsClock.now();   // this request's context just read (or refreshed) the agents
  keepWarm(e);
  // Every view starts (or joins) Core's read. A Core that answers within GRACE_MS is simply the answer, so a quick Core shows changes at once.
  // Only a slow read (4-9 s on a slow Core) is answered from the last good read, marked, while it finishes behind for the next view.
  const p = readBehind(e);
  if (!e.good || needsClock.now() - e.good.at >= NEEDS_STALE_MS) return p;   // none, or too old: the live answer, even 'couldn't be read'
  const live = await Promise.race([p, needsClock.wait(NEEDS_GRACE_MS)]);
  if (live && (live.known || !live.failed)) return live;
  const g = e.good;
  if (!g) return p;   // dropped by a write meanwhile
  // 'failed' still says the newest finished read failed, but a live read running behind it is a recovery
  // the page should watch (refreshing), so the mounted view picks it up when it lands.
  return { ...g.w, readMs: g.ms, servedFrom: new Date(g.at).toISOString(), refresh: (live && live.failed) || e.lastFailed ? "failed" : "running", refreshing: !!e.inflight };
}
// "The path on the card": how a question reached the person, from the
// queue's own record. Core has no lineage read yet (the quiet ask is GET /api/queue/:id/lineage), so the walk is ours, bounded:
//   the ask → the row it holds up (attention's `about`, the agent's parked row) → that row's chainOfRecord (oldest first) + handedOffFrom.
// The seats that held each row, oldest first, then the asker, make the line; the person themselves and repeats are dropped. A closed
// ancestor (done or handed on) "was settled below you". Nothing is invented: an unreadable row ends the walk, and fewer than two seats
// is no line (the card already says who it's from).
const PATH_ROWS = 8, PATH_READS = 24, PATH_KEEP = 2000, PATH_OPEN_TTL = 60_000;
const pathRows = new Map();   // `${daemonId}\n${qid}` -> { row, at }; closed rows don't change, open ones are kept a minute
export function _resetPathCache() { pathRows.clear(); }
const CLOSED = new Set(["done", "handed-off"]);
// A handed-on row was passed along, not settled. Only rows closed as done count (the "asks answered below you" clause
// needs Core's lineage read: no clause until then).
const SETTLED = new Set(["done"]);
async function pathOf(c, daemon, ask, parkedId, budget, selfParked = false) {
  const read = async (qid) => {
    const k = `${c.daemonId ?? ""}\n${qid}`, hit = pathRows.get(k);
    if (hit && (CLOSED.has(hit.row.state) || Date.now() - hit.at < PATH_OPEN_TTL)) return hit.row;
    if (budget.left <= 0) return null;
    budget.left--;
    const one = await daemon(`/api/queue/${encodeURIComponent(qid)}`).catch(() => null);
    if (one?.status !== 200 || one.body?.qitemId !== qid) return null;
    if (pathRows.size >= PATH_KEEP) pathRows.delete(pathRows.keys().next().value);
    pathRows.set(k, { row: one.body, at: Date.now() });
    return one.body;
  };
  const base = parkedId ? await read(parkedId) : ask;
  if (!base) return null;
  const chain = Array.isArray(base.chainOfRecord) ? base.chainOfRecord.filter((x) => typeof x === "string" && ID.test(x)) : [];
  if (typeof base.handedOffFrom === "string" && ID.test(base.handedOffFrom) && !chain.includes(base.handedOffFrom)) chain.push(base.handedOffFrom);
  const ancestors = [];
  for (const qid of chain.slice(-PATH_ROWS)) {   // the nearest ones, when a chain is long
    const row = await read(qid);
    // A row that can't be read (removed, on another host, or past this list's read budget) means the path isn't
    // known: no line. Stopping here and showing the rest drew a path with a silent gap ("gap0 → gap2" for gap0 → gap1 → gap2).
    if (!row) return null;
    ancestors.push(row);
  }
  const seats = [...ancestors.map((r) => r.destinationSession), ...(parkedId ? [base.destinationSession] : []), ask.sourceSession,
    ...(selfParked ? [ask.destinationSession] : [])];   // an agent's own row parked on the person: it ends with the agent holding it
  const through = [];
  for (const s of seats) {
    if (typeof s !== "string" || !s) continue;
    const who = classify(s, c.who);
    if (who.kind === "you" || through.at(-1)?.address === s) continue;
    through.push(who);
  }
  if (through.length < 2) return null;
  return { through, settled: ancestors.filter((r) => SETTLED.has(r.state)).length, bounded: chain.length > PATH_ROWS };
}

/** The team's waiting items, joined from needs-me and the queue, newest Core truth: ONE read of every person's asks (Core's attention with
 *  no view), each item read as the person it's for and labelled with them (`for`). The Viewing-as pick is a view of this list, never a
 *  filter on it. Returns { known, why?, items, sources, ... }.
 *  An action checks only the machine its item is on. `machine: null` reads home's own list and never the
 *  other machines (a machine that doesn't answer held every answer on home for 5 s); a machine id reads only the aggregate, reusing `agg`
 *  when the action already read it. Without the option (the views), both. */
export async function waiting(c, daemon, { machine, agg = null } = {}) {
  if (typeof machine === "string") {
    const remote = await remoteAsks(c, daemon, agg);
    return remote.known ? { known: true, items: remote.items, machinesDown: remote.down } : { known: false, failed: true, why: remote.note, items: [] };
  }
  // The other machines' read starts now, beside home's own reads, so a slow machine (Core gives each up to 5 s) never holds
  // home's list back by more than its own reads take. It never throws; a failure reads as "couldn't be checked".
  const remoteP = machine === null ? Promise.resolve({ items: [], note: null, down: [] })
    : remoteAsks(c, daemon).catch(() => ({ known: false, items: [], note: MACHINES_WORDS.unread, down: [], covered: null }));
  const cap = await daemon("/api/team-operations/capabilities");
  if (cap.status === 404) return { known: false, why: "This view needs a newer version of OpenRig on this machine.", items: [] };
  // failed: a read that didn't work this time (the cache keeps its last good read, marked); without it the answer is definite.
  if (cap.status !== 200) return { known: false, failed: true, why: "OpenRig isn't saying what's waiting on you right now.", items: [] };
  if (cap.body?.capabilities?.["needs-me.read"] !== "supported") return { known: false, why: "OpenRig isn't saying what's waiting on you right now.", items: [] };
  // Core's kind=action returns only the queue's asks and parks, in the same item shape and 'asked'
  // rule; the other legs are skipped and say so in their own sources. Needs you uses only the queue's actions and reads only the queue
  // source's state, so it asks for that. A Core without it ignores the parameter (same answer as before). No view: every person's items,
  // each with its recipient (Core's 'all' perspective).
  const att = await daemon("/api/attention?kind=action");
  if (att.status !== 200 || !Array.isArray(att.body?.items)) return { known: false, failed: true, why: "What's waiting on your team couldn't be read.", items: [] };
  // An item for no registered person (a question in a coding-agent conversation, a bare human seat) is the primary person's, as Core's own
  // views place it (its perspective's actingAs). With no primary (no one registered, or several and no default), it's nobody's in
  // particular: everyone's, with no label. Only the row and Core decide, never who asked for this read (it's shared by everyone here).
  const primary = typeof att.body.perspective?.actingAs?.person === "string" && PERSON_ADDR.test(att.body.perspective.actingAs.person) ? att.body.perspective.actingAs.person : null;
  const routedTo = routerOf(c, primary);
  const queued = (att.body.sources ?? []).filter((s) => s?.source === "queue");
  const src = queued.find((s) => s.state === "unavailable") ?? queued.find((s) => s.state === "partial") ?? queued[0];
  // Core answers 200 with its queue source 'unavailable' when the queue read threw. Every
  // ask comes from that source, so that is a FAILED read, never an empty one: the served cache keeps its last good read, marked failed,
  // and the badge and Home stay unknown rather than 'nothing waiting'.
  if (src?.state === "unavailable") return { known: false, failed: true, why: src.detail ?? "What's waiting on you couldn't be read.", items: [] };
  const asks = att.body.items.filter((x) => x?.kind === "action" && typeof x.id === "string" && x.id.startsWith("queue:")).map((x) => ({ ...x, qid: x.id.slice(6) })).filter((x) => ID.test(x.qid));
  // Each recipient's open rows, one list read each (eight at a time): a person, or a conversation its questions are addressed to.
  const recipients = [...new Set(asks.map((a) => a.recipient).filter((r) => typeof r === "string" && r))];
  const rows = new Map();
  let listBounded = false, rk = 0;
  await Promise.all(Array.from({ length: Math.min(8, recipients.length) }, async () => {
    for (;;) {
      const to = recipients[rk++]; if (!to) return;
      const list = await daemon(`/api/queue/list?${new URLSearchParams({ destinationSession: to, activeOnly: "1", limit: String(LIST_MAX), sort: "updated" })}`).catch(() => null);
      const got = list?.status === 200 && Array.isArray(list.body) ? list.body : Array.isArray(list?.body?.items) ? list.body.items : [];
      if (got.length >= LIST_MAX) listBounded = true;
      for (const r of got) if (r?.qitemId && !rows.has(r.qitemId)) rows.set(r.qitemId, r);
    }
  }));
  // Rows parked on a person (an agent's row blocked on them) aren't addressed to them: read those by id, eight at a time, up to
  // PARKED_MAX (past that they're counted as not read, never dropped silently).
  const toRead = asks.filter((a) => !rows.has(a.qid)), reading = toRead.slice(0, PARKED_MAX);
  let parkedUnread = toRead.length - reading.length, pk = 0;
  await Promise.all(Array.from({ length: Math.min(8, reading.length) }, async () => {
    for (;;) {
      const a = reading[pk++]; if (!a) return;
      const one = await daemon(`/api/queue/${encodeURIComponent(a.qid)}`).catch(() => null);
      if (one?.status === 200 && one.body?.qitemId === a.qid) rows.set(a.qid, one.body); else parkedUnread++;
    }
  }));
  const items = [], conversations = new Set();
  let unreadable = 0;
  const budget = { left: PATH_READS }, heldReads = { left: 8, rows: new Map() };
  for (const a of asks) {
    const row = rows.get(a.qid);
    if (row && systemRow(row)) continue;   // OpenRig's own housekeeping row: not shown, not unreadable
    const made = row ? teamItem(c, a, row, routedTo) : null;
    if (!made) { unreadable++; continue; }
    const { it, cx } = made;
    // A question in a person's own conversation: its conversation is noted for History.
    if (a.askedIn === "conversation" && typeof row.destinationSession === "string" && row.destinationSession) conversations.add(row.destinationSession);
    const parkedId = it.parked ? null : (Array.isArray(a.about) ? a.about.find((x) => x !== a.qid && ID.test(x)) : null) ?? null;
    it.path = await pathOf({ ...c, who: cx.who }, daemon, row, parkedId, budget, it.parked).catch(() => null);
    await heldAsker(daemon, it, cx.who, heldReads);
    items.push(it);
  }
  // The person's asks on home's other machines, each with its machine (read since the top of this call).
  const remote = await remoteP;
  // Keyed by (machine, id): the same qitem id on home and a remote, or on two remotes, is two people's questions, never one.
  const k = (i) => itemKey(i.id, i.machine), seen = new Set(items.map(k));
  // A held reply's title is worded for the card's own person, as the local ones are (cx.who), never for the viewer who started this shared
  // read; with no person for it, no one is "you" (CodeRabbit on #5747: Maya got Sam's "…answer to you?").
  for (const it of remote.items) if (!seen.has(k(it))) { seen.add(k(it)); const rp = typeof it.for?.address === "string" ? routedTo(it.for.address) : null;
    await heldAsker(daemon, it, rp ? c.as(rp).who : { ...c.who, person: null }, heldReads); items.push(it); }
  const partial = src?.state === "partial" ? (src.detail ?? "OpenRig showed only part of the list.") : src?.state === "unavailable" ? (src.detail ?? "Part of the list couldn't be read.") : null;
  return {
    known: true, items, readAt: att.body.readAt ?? new Date().toISOString(), unreadable, parkedUnread,
    partial: [partial, remote.note].filter(Boolean).join(" ") || null,
    // The machines that couldn't be checked, so the badge and Home never say a sure 'nothing' (or a sure count) without them.
    machinesDown: remote.down ?? [],
    machinesOff: remote.off ?? [],
    // The other machines Core's aggregate asked (null: not known), so the page can say when a paired machine's questions can't reach it.
    machinesCovered: Array.isArray(remote.covered) ? remote.covered : null,
    listBounded,
    conversations: [...conversations],
  };
}

/** Who a card is for, from Core's recipient alone: a person's address (<id>@external), a person's own seat (<their id>@<rig>, as classify
 *  reads it), else the primary person Core names (its perspective's actingAs), else nobody in particular. Never whoever asked for the read.
 *  @param {any} c @param {string | null} primary */
function routerOf(c, primary) {
  const ids = new Set((c.who?.people ?? []).map((/** @type {any} */ p) => p?.id).filter(Boolean));
  return (/** @type {unknown} */ r) => {
    if (typeof r === "string" && PERSON_ADDR.test(r)) return personAt(c, r);
    const id = addressIdentity(r);
    return personAt(c, id && ids.has(id) ? `${id}@external` : primary);
  };
}
/** One of the team's asks as its card: read as the person it's for, labelled with them, its asker, what it holds up, and whether it's an
 *  agent's row parked on them. Core's attention item `a`, its queue row. Null when the row isn't an item. @param {any} c @param {any} a
 *  @param {any} row @param {(r: unknown) => any} routedTo @returns {{ it: any, cx: any } | null} */
function teamItem(c, a, row, routedTo) {
  const p = routedTo(a.recipient), cx = c.as(p);
  const it = cx.item(row);
  if (!it) return null;
  forOf(it, p);
  // A team's question in the person's own conversation is theirs, "for you" (never parked on them).
  if (a.askedIn === "conversation") asConversationAsk(it, a, cx.who, row);
  const qid = row.qitemId;
  it.holdsUp = Array.isArray(a.about) ? a.about.filter((/** @type {any} */ x) => x !== qid).length : 0;
  // Team recovery: which items it holds up (Core's about, never this ask itself), so a decided card can link the work it freed.
  it.holdsUpIds = Array.isArray(a.about) ? a.about.filter((/** @type {any} */ x) => x !== qid && typeof x === "string" && ID.test(x)).slice(0, 3) : [];
  it.holdsUpBounded = Array.isArray(a.about) && (a.aboutTruncated === true || a.about.length >= 100);
  it.asker = typeof a.asker === "string" && a.asker ? classify(a.asker, cx.who) : it.askedIn ? it.asker : null;
  // Parked: an agent's row waiting on a person (its recipient is who it's blocked on, not whom it's addressed to). From the row alone.
  it.parked = !it.askedIn && typeof a.recipient === "string" && a.recipient !== row.destinationSession;
  it.revision = typeof a.revision === "string" && a.revision ? a.revision : it.revision;
  it.stream = c.stream(it.workstream);
  return { it, cx };
}
/** A held reply to a request row (held-for:<row id>): its asker is that row's sender, read once (a few per list), and the card names them
 *  ("Approve Ada's answer to Ana?"). A chat one already names its asker (held-for:chat:<address>). A row that can't be read leaves the title
 *  naming the agent alone. @param {any} daemon @param {any} it @param {any} who @param {{ left: number, rows: Map<string, string | null> }} reads */
/** An item as a viewer reads it, from one row, with a request row's held reply resolved to its asker before it's hidden from them (one
 *  read; the fail-open of hideHeld stays for an asker that can't be read). As the list and a write's answer take it (CodeRabbit on #5747:
 *  History and the find read showed the asker the held words). @param {any} c @param {any} daemon @param {any} row */
export async function viewedItem(c, daemon, row) {
  const raw = (c.rawItem ?? c.item)(row);
  if (!raw?.heldReply || raw.heldReply.asker || !c.rawItem) return c.rawItem ? c.hideHeld(raw) : raw;
  const copy = { ...raw, heldReply: { ...raw.heldReply } };
  await heldAsker(daemon, copy, c.who, { left: 1, rows: new Map() }).catch(() => {});
  return c.hideHeld(copy);
}
export async function heldAsker(daemon, it, who, reads) {
  const h = it?.heldReply;
  if (!h || h.asker || !h.for) return;
  // Read where the held reply lives: a paired machine's request row is on that machine.
  const key = `${it.machine ?? ""}/${h.for}`;
  if (!reads.rows.has(key)) {
    if (reads.left-- <= 0) return;
    reads.rows.set(key, await requestSender(daemon, h.for, it.machine ?? null));
  }
  const asker = reads.rows.get(key);
  if (!asker) return;
  h.asker = asker;
  it.title = heldWords.title(h.agent, heldPerson(asker, who)).slice(0, 160);
}
/** A request row's sender, read where it lives: home's Core, or a paired machine's through home's (remoteRow, ?host=). null: not read.
 *  @param {any} daemon @param {string} id @param {string | null} machine */
async function requestSender(daemon, id, machine) {
  if (machine) { const r = await remoteRow(daemon, machine, id).catch(() => ({})); return typeof r?.row?.sourceSession === "string" && r.row.sourceSession ? r.row.sourceSession : null; }
  const r = await daemon(`/api/queue/${encodeURIComponent(id)}`).catch(() => null);
  return r?.status === 200 && typeof r.body?.sourceSession === "string" && r.body.sourceSession ? r.body.sourceSession : null;
}
/** The one ask a write acts on, read for that write alone (never the whole team's list): on home, Core's attention opened at that item
 *  (one read); on another machine, the aggregate it already read. { known, item } where item is null when nothing waits on anyone there.
 *  @param {any} c @param {any} daemon @param {string} id @param {string | null} machine @param {any} now */
async function oneAsk(c, daemon, id, machine, now) {
  if (machine) {
    const w = await waiting(c, daemon, { machine, agg: now.agg });
    return { known: w.known, item: w.known ? w.items.find((/** @type {any} */ i) => i.id === id && (i.machine ?? null) === machine) ?? null : null };
  }
  const r = await daemon(`/api/attention?${new URLSearchParams({ kind: "action", item: `queue:${id}` })}`).catch(() => null);
  if (r?.status !== 200 || !Array.isArray(r.body?.items)) return { known: false, item: null };
  // Open and waiting on someone only when Core lists it among the asks (an opened row's detail alone may be any row).
  const a = r.body.items.find((/** @type {any} */ x) => x?.kind === "action" && x.id === `queue:${id}`);
  if (!a || !now.row || systemRow(now.row)) return { known: true, item: null };
  const primary = typeof r.body.perspective?.actingAs?.person === "string" && PERSON_ADDR.test(r.body.perspective.actingAs.person) ? r.body.perspective.actingAs.person : null;
  return { known: true, item: teamItem(c, a, now.row, routerOf(c, primary))?.it ?? null };
}

/** An item's one home: Needs you, in its own layer, when it's in this person's waiting set (the
 * same read Needs you draws, parked items included); otherwise Work. */
export function homeOf(w, id) {
  const it = w?.known ? w.items.find((i) => i.id === id && !i.machine) : null;   // home's own items (Work is home's too)
  return it ? { home: "needs", layer: it.layer } : { home: "work" };
}

// Give each waiting item its reference: its own ref: tag, else the interim map, allocating once (idempotent per item).
async function numbered(c, items) {
  if (!c.canWrite || !c.daemonId || !c.referencesKnown) return items;
  for (const it of items) {
    if (it.reference) continue;
    // GEN is only for items with no workstream. An item in a workstream that isn't registered yet gets its number once the stream
    // has a code.
    if (it.workstream && !(it.stream?.code && REF.test(`${it.stream.code}-0001`))) continue;
    const code = it.workstream ? it.stream.code : "GEN";
    const r = await c.store.update("references", (m) => allocate(m, { daemonId: c.daemonId, id: itemKey(it.id, it.machine), code }));
    if (r.ok && typeof r.result === "string") it.reference = { ref: r.result, source: "map" };
  }
  return items;
}

// The order used to be the count of rows each holds up, then oldest first, with nothing on the page saying so. Now two groups the page names: what holds up other work, then the rest,
// each newest first (by its last change); urgent first within a group.
const sortWaiting = (a, b) => ((b.holdsUp > 0 ? 1 : 0) - (a.holdsUp > 0 ? 1 : 0)) || ((b.urgency ? 1 : 0) - (a.urgency ? 1 : 0))
  || String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""));

// Who a write is recorded as. The verified actor when the host sends the split (their own person, or on the local route the configured
// customer seat); an older host without the split, the viewed person. Anyone else admitted (a person with no person of their own here, or
// this computer with no actor set) writes as the item's own person, with who acted beside it (actedByOf): never refused for it.
export const actingAs = (/** @type {any} */ viewer, /** @type {any} */ c) => !viewer || !("actorEntityId" in viewer) ? personAddress(c.person)
  : viewer.actorEntityId ? `${viewer.actorEntityId}@external` : viewer.actorSession || null;
/** Who actually acted, for the record, when the write goes as someone else: an admitted person's verified email, or on the local route
 *  this computer's unattributed person (Core's human@host). @param {any} viewer */
export const actedByOf = (viewer) => (!viewer || !("actorEntityId" in viewer) || viewer.actorEntityId || viewer.actorSession ? null
  : typeof viewer.admittedEmail === "string" ? viewer.admittedEmail : viewer.actorLocal ? UNATTRIBUTED : viewer.actorLocal === false ? DOOR_SOMEONE : null);
/** Who acted, by name, for the records that keep a name (a workstream's createdBy, editedBy and retiredBy; a recovery card's dismissal):
 *  who acted beside the write (actedBy), else the verified actor's own person, by name (else the email they signed in with), else, on
 *  the local route only, the viewed person. Behind a door the view never names who acted. @param {any} viewer @param {any} c */
export const actorName = (viewer, c) => c.actedBy
  ?? (viewer?.actorEntityId ? viewer.people?.find((/** @type {any} */ h) => h?.id === viewer.actorEntityId)?.name ?? viewer.admittedEmail ?? viewer.actorEntityId : null)
  ?? (c.door ? null : c.person?.name ?? null);
/** The address a write on `it` goes as: the actor, else the item's own person, else the viewed person (never behind a door, where the
 *  view doesn't decide who acts), else Core's person at the terminal.
 *  @param {any} c @param {any} [it] @returns {string} */
export const writerFor = (c, it) => c.actor ?? (typeof it?.for?.address === "string" ? it.for.address : null) ?? (c.door ? null : personAddress(c.person)) ?? UNATTRIBUTED;

/** Whose receipts a write keeps: the viewed person's, else the actor's own person, else the address that acted. @param {any} c @returns {string} */
const pidOf = (c) => c.person?.entityId ?? (typeof c.actor === "string" && PERSON_ADDR.test(c.actor) ? c.actor.slice(0, -"@external".length) : c.actedBy ?? UNATTRIBUTED);
/** Whose own view a Later, Hide or Acknowledge goes in: the viewed person's, else the actor's own person (their verified address's), else
 *  nobody's. Never the card's person's. @param {any} c @returns {any} */
const viewOf = (c) => c.person ?? (typeof c.actor === "string" && PERSON_ADDR.test(c.actor) ? personAt(c, c.actor) : null);
/** Later, Hide and Acknowledge are a person's own view: with nobody viewed there's no list to keep them in (a view word, not a refusal). */
export const NO_VIEW = "Later and Hide keep a list for the person you're viewing as. Choose who you are in the account menu to keep one.";
/** The people a viewer may view as (the Viewing-as picker): Core's list less the routing-only ones the config hides from it.
 *  @param {any} viewer @returns {{ id: string, name: string }[]} */
const pickable = (viewer) => {
  const hidden = new Set(Array.isArray(viewer?.hiddenPeople) ? viewer.hiddenPeople : []);
  return (Array.isArray(viewer?.people) ? viewer.people : []).filter((/** @type {any} */ p) => p && typeof p.id === "string" && /^[A-Za-z0-9][\w.-]{0,120}$/.test(p.id) && !hidden.has(p.id))
    .map((/** @type {any} */ p) => ({ id: p.id, name: typeof p.name === "string" && p.name ? p.name : p.id }));
};
/** Whether an item is the viewed person's own (routed to them), from the team's list. Nobody viewed: nothing is anyone's own.
 *  @param {any} c @param {any} i */
const ownItem = (c, i) => !!c.person && (!i?.for || i.for.address === personAddress(c.person));
/** This view of the team's list: each item's layer is the viewer's own (Later, Withdrawn), and the viewed person's own items lose their
 *  "For" label. Copies: the served read is the team's, never one view's. @param {any} c @param {any[]} items */
const viewOfTeam = (c, items) => items.map((i) => {
  const { for: whose, ...rest } = i;
  const it = { ...rest, layer: c.layerOf(i.id, i.machine ?? null, i.updatedAt) };
  // A held reply its acting asker reads: only the wait (context hideHeld), per viewer here, never in the shared read.
  return c.hideHeld(whose && !ownItem(c, i) ? seenBy(c, { ...it, for: whose }) : it);
});
/** Someone else's card, in the viewer's words. The team's list reads each card as its own person ("you" there is them), so for anyone else
 *  that "you" is the person by name ("Waiting on Maya"), and the viewer's own address is "you". @param {any} c @param {any} it */
function seenBy(c, it) {
  const f = it.for, me = personAddress(c.person);
  const who = (/** @type {any} */ w) => (!w || typeof w !== "object" ? w : w.kind === "you" ? { kind: "person", address: w.address || f.address, name: f.name }
    : w.kind === "person" && me && w.address === me ? { kind: "you", address: w.address } : w);
  for (const k of ["assignee", "from", "asker", "withdrawnBy", "answeredFor"]) if (it[k]) it[k] = who(it[k]);
  if (it.ask?.recorded?.by) it.ask = { ...it.ask, recorded: { ...it.ask.recorded, by: who(it.ask.recorded.by) } };
  if (it.delegatedDecision?.by) it.delegatedDecision = { ...it.delegatedDecision, by: who(it.delegatedDecision.by) };
  if (Array.isArray(it.path?.through)) it.path = { ...it.path, through: it.path.through.map(who) };
  if (typeof it.stateWords === "string") it.stateWords = it.stateWords.replace(/^Waiting on you$/, `Waiting on ${f.name}`).replace(/^For you · FYI$/, `For ${f.name} · FYI`);
  return it;
}
/** Yours first, then the team's (the pick is a sort, not a filter). @param {any} a @param {any} b */
const yoursFirst = (a, b) => (a.for ? 1 : 0) - (b.for ? 1 : 0);

const projectBases = new Map();   // project id -> { at, answer }
export async function handle(req, res, args) {
  const { path, viewer, daemon, json, readBody, cfg } = normalize(args);
  const tReq = Date.now();   // what building the request context costs (a cold agentsOf reads /api/rigs), shown as ctx;dur
  const c = await requestContext({ viewer, daemon, cfg, netName: args?.netName, netAddress: args?.netAddress });
  const ctxMs = Date.now() - tReq;
  const sub = path.replace(/^\/+/, "");

  // A project's own folder, as a Files reference to its project.yaml, so an item's project-relative evidence path resolves where the
  // project keeps it (a path like 'missions/zines/…/next-design-proposal.md' used to read '(not available)'). Read only
  // when a card with such a path opens, never on the polled list; kept a minute per project and path.
  // The project folder FIRST, then the old root rule. With ?path= the answer is ok only when that file is in the project's
  // folder; otherwise not ok, and the card keeps today's root-relative link (a root-relative 'team-rig/missions/m/PROOF.md' still opens).
  if (req.method === "GET" && sub === "project-base") {
    const q = new URL(req.url, "http://x").searchParams, id = q.get("project") ?? "", rel = q.get("path");
    const key = `${id}\n${rel ?? ""}`, hit = projectBases.get(key);
    if (hit && Date.now() - hit.at < 60_000) return json(res, 200, hit.answer);
    const dir = await projectDirOf(cfg?.roots, id).catch(() => null);
    const file = dir ? resolveFileReference(cfg?.roots, nodePath.join(dir, "project.yaml")) : null;
    const target = file && typeof rel === "string" && rel && !rel.startsWith("/") ? resolveFileReference(cfg?.roots, nodePath.join(dir, rel)) : null;
    const targetRel = target && cfg?.roots?.[target.root] ? nodePath.relative(dir, nodePath.join(cfg.roots[target.root], target.path)) : null;
    const inProject = targetRel !== null && targetRel !== ".." && !targetRel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(targetRel);
    const answer = !file ? { ok: false, why: "That project's folder isn't in this Studio's Files." }
      : rel != null && !inProject ? { ok: false, why: "That file isn't in this project's folder." } : { ok: true, file };
    if (projectBases.size > 200) projectBases.clear();
    projectBases.set(key, { at: Date.now(), answer });
    return json(res, 200, answer);
  }
  if (req.method === "GET" && (sub === "items" || sub === "badge")) {
    const url = new URL(req.url, "http://x"), t0 = Date.now();
    // When each read this answer waits on arrived (ms from t0), for the Server-Timing header: a slow first draw names its own cause.
    const arrived = { waiting: NaN, rec: NaN };
    const stamp = (/** @type {"waiting" | "rec"} */ k) => (/** @type {any} */ v) => { arrived[k] = Date.now() - t0; return v; };
    // Nobody chosen: the team's list with no one's own first, Current only (Later, Declined and History are each person's own view).
    const everyone = !c.person;
    // Team recovery: the host's conditions (a team waiting for a sign-in, a stopped agent with open work), beside the queue's
    // asks; read alongside, never after. null when this host has none to give (an older host, a test) or they couldn't be read.
    // The badge (which Home's line reads) takes the kept conditions and asks the host to freshen them: the host's one shared read starts
    // behind kept ones older than its 15 s, or answers when none are kept, so an agent at a prompt counts on a fresh Studio before anyone
    // opens Needs you. It waits only RECOVERY_GRACE_MS for that read, as the list does.
    const recP = (typeof args?.recovery === "function" ? Promise.resolve(args.recovery(c, sub === "badge" ? { keptOnly: true, freshen: true } : { keptOnly: false })).catch(() => null) : Promise.resolve(null)).then(stamp("rec"));
    const warm = req.headers?.["x-studio-warm"] === "1";   // startup reads warm the cache, not the record of human visits
    // The team's one read (served), then this view of it: the viewer's own layers, and their own items unlabelled.
    const team = await servedWaiting(c, daemon, cfg, { note: !warm }).then(stamp("waiting"));
    // A read that FAILED (with no earlier good one) is 'unread' on the badge: "?", never no badge, which reads as nothing waiting. An older
    // OpenRig is no count at all (no badge), as before.
    if (!team.known) return sub === "badge" ? json(res, 200, { count: null, ...(team.failed === true ? { unread: true } : {}) }) : json(res, 200, { known: false, why: team.why, canWrite: false, ...(team.failed === true ? { failed: true } : {}) });
    const w = { ...team, items: viewOfTeam(c, team.items) };
    await rememberConversations(c, w.conversations);   // the badge's read too: a question seen only as the badge still reaches History
    // A terminal prompt whose agent's own ask is already here keeps that card as its answer route, never a second card
    // Team recovery cold reads every paired machine's agents (slow with many paired), so it never holds the list back:
    // past a short grace the last kept conditions answer (the host keeps them up to 10 min), the read finishes behind, and the page asks
    // again (conditionsRefreshing) to show it. A warm one (kept 15 s) is simply the answer.
    const hasRecovery = typeof args?.recovery === "function";
    let rec = !hasRecovery ? await recP : await Promise.race([recP, needsClock.wait(RECOVERY_GRACE_MS).then(() => RECOVERY_LATE)]);
    const conditionsRefreshing = rec === RECOVERY_LATE;
    if (conditionsRefreshing) rec = await Promise.resolve(args.recovery(c, { keptOnly: true })).catch(() => null);
    // The conditions' answer came before the queue's read was in, and that read may have heard a machine the conditions excused as off:
    // the host's same check again, now (a machine heard from since makes them unread).
    if (hasRecovery && typeof args?.recoveryCheck === "function") rec = args.recoveryCheck(rec);
    const recNow = (Array.isArray(rec?.current) ? rec.current : []).filter((x) => !askedAlready(x, w.items)), recCleared = Array.isArray(rec?.cleared) ? rec.cleared : [];
    // Conditions the badge can't vouch for make its count partial (n+), so neither it nor Home says a sure "nothing" without them: none
    // read (failed, or still being read with nothing kept), this machine's roster or a stopped agent's open work unread (rec.unread), or a
    // read with no conditions list.
    // A kept read answers while its read runs, whatever it holds: a count above 0 as it was, and a kept read with nothing in it a sure 0
    // (a slow, quiet machine read "?" for ever, while Needs you said nothing was waiting). A clearing or a new one shows at the next read.
    const conditionsUnknown = hasRecovery && (rec == null || rec.unread === true || !Array.isArray(rec.current));
    // One card per thing waiting: a machine's own "sign in" ask is its current Sign-in card, never a second card or count.
    let own = w.items.filter((i) => !signinAskFolded(i, recNow));
    // An open update (Core's intent 'update') is for the person's information, not waiting on them: it lists under FYI and is counted
    // there, never in Current or the badge (FYI was empty while Core held 8+ updates, all of them in Current).
    own = own.map((i) => (i.layer === "current" && i.ask?.intent === "update" ? { ...i, layer: "fyi", update: true } : i))
      .filter((i) => !(i.update && c.mine?.[UPDATE + i.id]));   // acknowledged or hidden: the viewer's own record (ackUpdate)
    // Another machine that couldn't be checked is missing from the count: 'n+'.
    const machinesUnread = (w.machinesDown?.length ?? 0) > 0;
    // A permission prompt counts after a short settle: one the person's standing rule answers in
    // seconds never flashes into the badge. Needs you's list still shows it at once.
    const settled = (/** @type {any} */ i) => !i.permission || !(Date.now() - Date.parse(i.createdAt ?? i.at ?? "") < PERMISSION_SETTLE_MS);
    // The badge is routing: what waits on the viewed person (everything, with nobody chosen). The list below is the whole team's.
    // refreshing: partial while the team's conditions are still being read (a cold first read, nothing kept yet) or are settling (the
    // kernel still starting: host.mjs recoveryFor), so the badge's reader reads again until they're whole (needs badge()), as the list's
    // page does on conditionsRefreshing. A partial read that has finished (genuinely unread) isn't refreshing: it stays n+.
    const partial = machinesUnread || w.refresh === "failed" || !!w.partial || conditionsUnknown;
    if (sub === "badge") return json(res, 200, { count: (w.refresh === "failed" ? 0 : own.filter((i) => i.layer === "current" && settled(i) && (everyone || ownItem(c, i))).length) + recNow.length, ...(partial ? { partial: true } : {}), ...(partial && (conditionsRefreshing || rec?.settling === true) ? { refreshing: true } : {}) });   // a failed or partial read: 'n+', never a sure count
    // References go on the team's served items themselves (allocated once each), then this view takes them.
    await numbered(c, team.items);
    const refOf = new Map(team.items.map((i) => [itemKey(i.id, i.machine ?? null), i.reference]));
    own = own.map((i) => (i.reference ? i : { ...i, reference: refOf.get(itemKey(i.id, i.machine ?? null)) ?? i.reference }));
    // A person's open UPDATES: Core serves them as attention kind 'update', beside its proof and workflow updates, and that read takes
    // seconds, so the waiting read above (actions only) never sees them (on Core 0.7.32: FYI empty while Core held 7 open
    // updates). The viewed person's own open rows are one cheap list read: their open updates join FYI, counted there.
    if (!everyone) {
      const seen = new Set(own.map((i) => itemKey(i.id, i.machine ?? null)));
      const open = await daemon(`/api/queue/list?${new URLSearchParams({ destinationSession: personAddress(c.person), state: OPEN_STATES.join(","), limit: "200" })}`).catch(() => null);
      const rows = open?.status === 200 && Array.isArray(open.body) ? open.body : [];
      for (const row of rows) {
        if (row?.humanIntent !== "update" || !ID.test(row.qitemId ?? "") || seen.has(itemKey(row.qitemId, null)) || c.mine?.[UPDATE + row.qitemId]) continue;
        const i = c.item(row); if (!i) continue;
        const l = i.layer ?? "current";
        own.push({ ...i, layer: l === "current" ? "fyi" : l, update: true, stream: c.stream(i.workstream) });
      }
    }
    const layer = !everyone && ["current", "fyi", "later", "withdrawn", "decided"].includes(url.searchParams.get("layer")) ? url.searchParams.get("layer") : "current";
    let items = own.filter((i) => i.layer === (layer === "decided" ? "-" : layer));
    let extra = {};
    // Decided and the closed part of Withdrawn are history, so they show the recent window (the newest 50 inside it).
    const win = ["withdrawn", "decided"].includes(layer) ? windowOf(url.searchParams.get("window")) : null;
    const since = win?.since ? { updatedSince: win.since } : {};
    if (win) extra.window = { days: win.days, since: win.since, next: win.next, bounded: null };
    if (layer === "fyi") {
      const since = new Date(Date.now() - UPDATE_DAYS * 86_400_000).toISOString();
      const done = await daemon(`/api/queue/list?${new URLSearchParams({ destinationSession: personAddress(c.person), state: "done", sort: "updated", limit: String(UPDATE_POOL), updatedSince: since })}`).catch(() => null);
      const rows = done?.status === 200 && Array.isArray(done.body) ? done.body : null;
      if (!rows) extra.updatesWhy = "Recent updates couldn't be read.";
      else {
        // One bounded pool of closed rows, then at most 50 updates. Decisions in that pool never masquerade as the update bound.
        const ownUpdate = (r) => r?.state === "done" && r.humanIntent === "update" && ID.test(r.qitemId ?? "") && r.destinationSession === personAddress(c.person) && !c.mine?.[UPDATE + r.qitemId];
        const qualified = rows.filter(ownUpdate), fresh = qualified.slice(0, UPDATE_MAX);
        // Complete compact rows eight at a time. A row may change between the list and detail reads: re-check its person and kind.
        let k = 0;
        await Promise.all(Array.from({ length: Math.min(8, fresh.length) }, async () => {
          for (;;) {
            const at = k++; if (at >= fresh.length) return;
            if (typeof fresh[at].body === "string") continue;
            const one = await daemon(`/api/queue/${encodeURIComponent(fresh[at].qitemId)}`).catch(() => null);
            if (one?.status === 200 && one.body?.qitemId === fresh[at].qitemId && ownUpdate(one.body)) fresh[at] = one.body;
            else { fresh[at] = null; if (one?.status !== 200) extra.updatesWhy = "Some recent updates couldn't be read."; }
          }
        }));
        items = items.concat(fresh.filter(Boolean).map((r) => c.item(r)).filter(Boolean).map((i) => ({ ...i, layer: "fyi", update: true, stream: c.stream(i.workstream) })));
        if (qualified.length > UPDATE_MAX) extra.updatesBounded = true;
        if (rows.length >= UPDATE_POOL) extra.updatesPoolBounded = true;
      }
    }
    if (layer === "withdrawn") {
      // Also asks whose Core row closed without this person's answer: derived from Core, read-only.
      const closed = await daemon(`/api/queue/list?${new URLSearchParams({ destinationSession: personAddress(c.person), state: "canceled", sort: "updated", limit: "50", ...since })}`);
      const rows = closed.status === 200 && Array.isArray(closed.body) ? closed.body : [];
      items = items.concat(rows.map((r) => c.item(r)).filter(Boolean).map((i) => ({ ...i, withdrawnBy: i.from, readOnly: true, stream: c.stream(i.workstream) })));
      extra = { ...extra, closedBounded: rows.length >= 50 };
      if (extra.window && rows.length >= 50) extra.window.bounded = { limit: 50 };
      // What this person withdrew that has since closed in Core (a Withdraw answers 'Declined by …') and so isn't in the
      // open list: home's from Core's own row, another machine's from Studio's record of the Withdraw. Newest first, at most WD_MAX.
      const shown = new Set(items.map((i) => itemKey(i.id, i.machine ?? null)));
      const gone = Object.entries(c.mine ?? {}).filter(([k, v]) => v?.layer === "withdrawn" && !shown.has(k) && !k.startsWith(UPDATE) && (!win?.since || String(v.at ?? "") >= win.since))
        .sort((x, y) => String(y[1].at ?? "").localeCompare(String(x[1].at ?? ""))).slice(0, WD_MAX);
      const me = personAddress(c.person);
      const machineNames = gone.some(([, v]) => typeof v.machine === "string") ? machinesPlace.names(daemon) : new Map();
      const closedItems = await Promise.all(gone.map(async ([k, v]) => {
        const id = k.includes("/") ? k.slice(k.indexOf("/") + 1) : k, machine = typeof v.machine === "string" ? v.machine : null;
        if (!ID.test(id)) return null;
        let row = null;
        if (!machine) { const one = await daemon(`/api/queue/${encodeURIComponent(id)}`).catch(() => null); row = one?.status === 200 && one.body?.qitemId === id && one.body.destinationSession === me ? one.body : null; }
        row ??= { qitemId: id, summary: v.title || "(no summary)", state: "done", destinationSession: me, sourceSession: typeof v.from === "string" ? v.from : null, tags: [], tsUpdated: v.at ?? null };
        const i = c.item(row); if (!i) return null;
        if (machine && i.from?.kind === "unknown" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(i.from.address ?? "")) i.from = { ...i.from, kind: "agent", name: i.from.address.split("@")[0] };
        return { ...i, ...(machine ? { machine, machineName: machineNames.get(machine) ?? UNNAMED_MACHINE } : {}), layer: "withdrawn", readOnly: true, stream: c.stream(i.workstream) };
      }));
      items = items.concat(closedItems.filter(Boolean));
      // Each declined card says it was declined and why (the person's own words, from Studio's record), never "Answered".
      items = items.map((i) => { const v = c.mine?.[itemKey(i.id, i.machine ?? null)]; return v?.layer === "withdrawn" ? { ...i, declined: { reason: typeof v.reason === "string" ? v.reason : "", at: v.at ?? null } } : i; });
      if (Object.values(c.mine ?? {}).filter((v) => v?.layer === "withdrawn").length > WD_MAX) extra = { ...extra, closedBounded: true };
    }
    if (layer === "decided") {
      // History lists (and counts) up to HISTORY_MAX: its sidebar count goes up as cards are answered, so it's read whole up
      // to there, never cut at a page's worth.
      const done = await daemon(`/api/queue/list?${new URLSearchParams({ destinationSession: personAddress(c.person), state: "done", sort: "updated", limit: String(HISTORY_MAX), ...since })}`);
      const rows = done.status === 200 && Array.isArray(done.body) ? done.body : null;
      if (!rows) return json(res, 200, { known: false, viewKey: c.person?.entityId ?? null, layer, items: [], why: "What you decided couldn’t be read.", canWrite: false, failed: true });
      // Without the mirror, the cheap count covers closed local items, not History cards: list rows
      // omit answer records. With the mirror, reuse its cached decision verdicts for the person's own cards.
      const counted = rows.filter((r) => r?.humanIntent !== "update").length;
      if (url.searchParams.get("count") === "1") {
        const mirrored = cfg?.needsMirror === true;
        const count = mirrored ? (await ownDecided(c, daemon, cfg, rows, true)).count : counted;
        return json(res, 200, { known: true, viewKey: c.person?.entityId ?? null, layer, window: extra.window,
          count, countScope: mirrored ? "local-cards" : "closed-items", bounded: rows.length >= HISTORY_MAX, items: [] });
      }
      // The full list keeps main's ownDecided rule, including answered network copies and bounded reads.
      const decidedOwn = await ownDecided(c, daemon, cfg, rows, false);
      const recordedUnread = decidedOwn.recordedUnread;
      items = decidedOwn.items;
      // Decided is what was decided BY you or FOR you. In a shared workspace a person may answer an ask addressed to
      // someone else (Core accepts it as theirs), and should find that decision where they'd look. Found from this person's own answer
      // rows (each names the ask it answers), each ask read once, bounded; kept only when Core's recorded answer is this person's.
      const me = personAddress(c.person), seen = new Set(items.filter((i) => !i.machine).map((i) => i.id));   // home's answers vs home's asks
      let own; try { own = await daemon(`/api/queue/list?${new URLSearchParams({ sourceSession: me, tag: "human-answer", sort: "updated", limit: String(HISTORY_MAX), ...since })}`); } catch { own = null; }
      const ownRows = own?.status === 200 && Array.isArray(own.body) ? own.body.filter((r) => r?.sourceSession === me && Array.isArray(r.tags) && r.tags.includes("human-answer")) : [];
      if (own && own.status !== 200) extra = { ...extra, answeredForUnread: true };
      const fromAnswers = new Set(ownRows.map((r) => (typeof r.replyTo === "string" && r.replyTo) || (r.tags.find((t) => typeof t === "string" && t.startsWith("reply-to:")) ?? "").slice(9)));
      const cands = [...new Set([...fromAnswers,
        // And the box cards answered in the network's Needs you: Core records that answer on the card itself, as a relay (no answer row of
        // the person's own to find it by). Found from this Studio's own record of the cards it copied the "ask" way; each is kept below only
        // when Core's recorded answer is this person's, never from Studio's own record of who answered.
        ...askCopies(cfg)])].filter((id) => ID.test(id) && !seen.has(id));
      const fkey = (id) => [cfg?.dataDir, cfg?.daemon, c.daemonId, id].map((x) => x ?? "").join("\n");
      const known = (id) => { const e = followed.get(fkey(id)); return e && Date.now() - e.at < FOLLOW_TTL ? e.row : null; };
      const forOthers = [];
      const consider = (row) => {
        if (row.state !== "done" || row.destinationSession === me) return;
        // History's window: the answer rows' read is windowed already, so a card found from one is in it; a card found only from this
        // Studio's own copies (askCopies keeps cards of every age, answered on the network) is kept to the window by its own last change.
        if (since.updatedSince && !fromAnswers.has(row.qitemId) && String(row.tsUpdated ?? "") < since.updatedSince) return;
        const last = Array.isArray(row.answers) ? row.answers.at(-1) : null;
        if (last?.by !== me) return;   // someone answered after this person: not theirs to show as decided
        const it = c.item(row); if (it?.ask?.recorded) forOthers.push({ ...it, stream: c.stream(it.workstream), answeredFor: classify(row.destinationSession, c.who) });
      };
      for (const id of cands) { const row = known(id); if (row) consider(row); }
      // Never checked first, then the longest unchecked (stable otherwise): the bound moves through the asks it can't settle; a done
      // ask past its hour sorts as never checked, in its old place (the wide-gap limit above).
      const lastChecked = (/** @type {string} */ id) => stillOpen.get(fkey(id)) ?? -1;
      const toRead = cands.filter((id) => !known(id)).map((id, i) => ({ id, i })).sort((x, y) => lastChecked(x.id) - lastChecked(y.id) || x.i - y.i).map((x) => x.id), askIds = toRead.slice(0, FOLLOW_READS);
      if (toRead.length > FOLLOW_READS) extra = { ...extra, answeredForBounded: true };   // more asks than one read follows: said, never silent
      let ai = 0;
      await Promise.all(Array.from({ length: Math.min(8, askIds.length) }, async () => {
        for (;;) {
          const id = askIds[ai++]; if (!id) return;
          const checked = () => { stillOpen.delete(fkey(id)); stillOpen.set(fkey(id), Date.now()); if (stillOpen.size > FOLLOW_KEEP) stillOpen.delete(stillOpen.keys().next().value); };
          let one; try { one = await daemon(`/api/queue/${encodeURIComponent(id)}`); } catch { checked(); continue; }
          const row = one?.status === 200 && one.body?.qitemId === id ? one.body : null;
          if (!row) { checked(); continue; }   // unreadable: its turn comes round again after the others
          if (row.state === "done") {   // an open ask can still be answered or closed: read again next time
            followed.delete(fkey(id)); followed.set(fkey(id), { at: Date.now(), row }); stillOpen.delete(fkey(id));
            if (followed.size > FOLLOW_KEEP) followed.delete(followed.keys().next().value);
          } else checked();
          consider(row);
        }
      }));
      // The questions answered from the person's own conversations (in either place), from Core's own record of where and when.
      const conv = await conversationHistory(c, daemon, cfg, since);
      if (conv.unread) extra = { ...extra, conversationUnread: true };
      if (conv.bounded) extra = { ...extra, conversationBounded: true };
      // A Withdraw answers through Core ('Declined by …') and lists under Withdrawn, so it isn't also a decision here.
      // The answers this person gave on other machines (Studio's note, each read back there).
      const remote = await remoteDecidedItems(c, daemon, since, cfg);
      items = items.concat(forOthers, conv.items, remote).filter((i) => c.mine?.[itemKey(i.id, i.machine ?? null)]?.layer !== "withdrawn");
      if (ownRows.length >= HISTORY_MAX) extra = { ...extra, answeredForBounded: true };   // a full read may have more; a short one has them all
      // An unprovenanced person's answer reads as theirs, in Slack, only on
      // positive evidence (recordedViaSlack: the gateway's post to that person + the answer's own Slack reply row). Only such answers are
      // checked (their transitions and reply row), eight at a time; an unread one keeps Core's attribution.
      const check = items.filter((i) => i.ask?.recorded && !i.ask.recorded.provenance && i.ask.recorded.reply && ["you", "person"].includes(i.ask.recorded.by?.kind));
      let k = 0;
      await Promise.all(Array.from({ length: Math.min(8, check.length) }, async () => {
        for (;;) {
          const i = check[k++]; if (!i) return;
          let tr; try { tr = await daemon(`/api/queue/${encodeURIComponent(i.id)}/transitions`); } catch { continue; }
          const hist = tr?.status === 200 ? (Array.isArray(tr.body) ? tr.body : Array.isArray(tr.body?.transitions) ? tr.body.transitions : null) : null;
          if (await recordedViaSlack(daemon, i, hist)) i.ask = { ...i.ask, recorded: { ...i.ask.recorded, via: "slack" } };
        }
      }));
      // Each included source can leave unseen cards behind; the visible-card count is then a floor.
      extra = { ...extra, bounded: rows.length >= HISTORY_MAX || extra.answeredForBounded === true || extra.conversationBounded === true
        || extra.answeredForUnread === true || extra.conversationUnread === true || recordedUnread > 0, recordedUnread };
      if (extra.window && rows.length >= HISTORY_MAX) extra.window.bounded = { limit: HISTORY_MAX };
    }
    items.sort((a, b) => yoursFirst(a, b) || sortWaiting(a, b));
    // Whether this person was emailed about a card (needs-notify.mjs): home's cards only, from this Studio's own record.
    if (c.person) { const mails = mailsOf(cfg, c.person.entityId); if (mails.size) for (const i of items) if (!i.machine && mails.has(i.id)) i.mail = mails.get(i.id); }
    // The conditions lead the current layer (they're why the team isn't working); cleared ones are History, with the recent answers.
    if (layer === "current") items = recNow.concat(items);
    if (layer === "decided") items = items.concat(recCleared);
    if (layer === "decided") extra = { ...extra, count: items.length };
    const counts = { current: 0, fyi: 0, later: 0, withdrawn: 0 };
    // Failed-refresh cards remain visible as dated evidence, not a lower bound on current work.
    for (const i of own.filter((i) => w.refresh !== "failed" || i.layer !== "current")) counts[i.layer] = (counts[i.layer] ?? 0) + 1;
    // Decline normally closes the ask in Core, so it leaves the waiting set but remains in this person's Declined view. Count those
    // stored records too, without another history read on every poll. A row still in the waiting set was already counted above.
    const waitingKeys = new Set(w.items.map((i) => itemKey(i.id, i.machine ?? null)));
    for (const [key, record] of Object.entries(c.mine ?? {})) {
      const id = key.includes("/") ? key.slice(key.indexOf("/") + 1) : key;
      if (record?.layer === "withdrawn" && ID.test(id) && !waitingKeys.has(key)) counts.withdrawn++;
    }
    counts.current += recNow.length;
    const streams = new Map();
    // A card counts in its workstream and in each one it's also in (the one rule), as Work's tree counts it.
    for (const i of own.filter((x) => x.layer === "current")) for (const k of [i.workstream ?? "", ...(Array.isArray(i.alsoIn) ? i.alsoIn : [])]) streams.set(k, (streams.get(k) ?? 0) + 1);
    // What waits on the viewed person now, counted as the badge counts it (their own cards and the team's conditions), so the page's
    // badge and the nav's agree while the list shows the whole team.
    const yours = everyone ? null : own.filter((i) => i.layer === "current" && ownItem(c, i)).length + recNow.length;
    // What this answer cost (needs: this request) and what its waiting read cost when it was made (core), as a Server-Timing
    // header (curl -i, devtools), never in the body: the shell's cache compares bodies, so a changing number would redraw every visit.
    const phase = (/** @type {string} */ k, /** @type {number} */ v) => (Number.isFinite(v) ? `, ${k};dur=${v}` : "");
    res?.setHeader?.("Server-Timing", `ctx;dur=${ctxMs}, needs;dur=${Date.now() - t0}${Number.isFinite(w.readMs) ? `, core;dur=${w.readMs}` : ""}${w.servedFrom ? `, served;desc="${w.refresh}"` : ""}`
      + phase("waiting", arrived.waiting) + phase("rec", arrived.rec));
    return json(res, 200, {
      // A UI state key for the selected queue perspective, not authentication or a message envelope.
      known: true, viewKey: c.person?.entityId ?? null, viewAddress: personAddress(c.person), ...(everyone ? { everyone: true, people: pickable(viewer) } : { yours }), layer, items, counts, readAt: w.readAt, partial: w.partial, unreadable: w.unreadable + w.parkedUnread, listBounded: w.listBounded, ...extra,
      machinesCovered: Array.isArray(w.machinesCovered) ? w.machinesCovered : null,
      // The machines this read couldn't check: the page says a card there "couldn't be read", never "not waiting".
      machinesDown: Array.isArray(w.machinesDown) ? w.machinesDown.slice(0, 50) : [],
      machinesOff: Array.isArray(w.machinesOff) ? w.machinesOff.slice(0, 50) : [],
      // The team's conditions came from the kept read while a fresh one runs: the page asks again to show it.
      ...(conditionsRefreshing ? { conditionsRefreshing: true } : {}),
      // A waiting read served from before says when it was read and whether the newest read failed.
      ...(w.servedFrom ? { servedFrom: w.servedFrom, refresh: w.refresh, refreshing: w.refreshing === true } : {}),
      workstreams: c.streams.map((s) => ({ id: s.id, name: s.name, code: s.code, count: streams.get(s.id) ?? 0 })),
      unregistered: [...streams.keys()].filter((k) => k && !c.streams.some((s) => s.id === k)).map((k) => ({ id: k, count: streams.get(k) })),
      none: streams.get("") ?? 0,
      // Everyone admitted answers any card: as themselves, or as the card's person with who acted recorded (writerFor, actedByOf).
      canWrite: c.canWrite, canAnswer: true, answerWhy: null,
      // This Studio sends a person's words with their picks (textFor): a page served by an older one never sends them together.
      wordsWithPicks: true,
      readOnlyWhy: c.readOnlyWhy, layersKnown: c.layersKnown, referencesKnown: c.referencesKnown,
      notices: c.missing,
    });
  }

  if (req.method === "GET" && sub === "sent") return sentList(c, daemon, json, res);
  if (req.method === "GET" && sub === "workstreams") {
    // retiredCodes: codes never used again, so a page or an agent making a code from a name skips them as it skips the codes in use.
    // keptOn: Home shows a paired machine's Press, so these are that machine's workstreams, brought over with its Press (press-streams.mjs),
    // and they're changed there. The Press is brought up to date first, as Home does, so this page doesn't wait for Home to be opened.
    const kept = keptOn(cfg);
    if (!kept) {
      const reg = c.store?.read?.("workstreams");
      return json(res, 200, { known: c.workstreamsKnown, streams: c.streams, retiredCodes: reg?.ok && Array.isArray(reg.data?.retiredCodes) ? reg.data.retiredCodes : [] });
    }
    await refreshPressFrom(pressDir(cfg), daemon).catch(() => null);
    const name = await machineNameOf(daemon, kept.machine);
    const reg = readStreams(cfg, c.store, { name });
    const streams = reg.ok ? reg.data.streams.filter((/** @type {any} */ x) => x && typeof x.id === "string") : [];
    return json(res, 200, { known: reg.ok, ...(reg.ok ? {} : { why: reg.why }), streams, retiredCodes: reg.ok ? reg.data.retiredCodes : [], keptOn: { machine: kept.machine, name } });
  }
  // One item by its ref or qitem id, at any age: an old page's ask whose card the views don't hold (Decided
  // keeps the newest 50 of 14 days) opens live, as Answered (who, when, the answer), or says it was closed; it never dead-ends. Anyone's
  // ask (a card for someone else says whose it is); the waiting ones are in the team's list, so a still-open one answers { open: true } and
  // the page finds it there. An agent's own row (not addressed to a person, never parked on one) isn't an ask: Work shows it.
  if (req.method === "GET" && sub === "find") {
    const text = String(new URL(req.url, "http://x").searchParams.get("ref") ?? "").trim().replace(/^#/, "");
    // As a person types it, the way findRef reads it: "pay-146" and "PAY-0146" are the same ref.
    const m = /^([A-Z]{2,4})-?0*(\d{1,6})$/.exec(text.toUpperCase()), upper = m ? `${m[1]}-${m[2].padStart(4, "0")}` : "";
    const hit = upper && REF.test(upper) ? await idForRef(daemon, c.store, c.daemonId, upper) : /^qitem-[\w-]{6,160}$/.test(text) ? { id: text } : null;
    if (!hit?.id) return json(res, 200, { found: false, ...(hit?.ambiguous ? { ambiguous: true } : {}) });
    const one = await daemon(`/api/queue/${encodeURIComponent(hit.id)}`).catch(() => null);
    const row = one?.status === 200 && one.body?.qitemId === hit.id ? one.body : null;
    if (!row) return json(res, 200, { found: false });
    const me = personAddress(c.person), toPerson = (/** @type {unknown} */ a) => typeof a === "string" && (PERSON_ADDR.test(a) || (!!me && a === me));
    // An agent's row parked on someone, or one this Studio emailed someone about (anyone: needs-notify's record names whom): its link
    // still opens to what became of it.
    const mailed = !toPerson(row.destinationSession) ? mailedTo(cfg, row.qitemId) : null;
    const parkedRow = !toPerson(row.destinationSession) && (toPerson(row.blockedOn) || !!mailed);
    if (!toPerson(row.destinationSession) && !parkedRow) return json(res, 200, { found: false });
    // Whose it is: a card for someone other than the viewed person says so ("For Maya").
    const whose = personAt(c, toPerson(row.destinationSession) ? row.destinationSession : toPerson(row.blockedOn) ? row.blockedOn : mailed ? `${mailed}@external` : null);
    const label = (/** @type {any} */ it) => (whose && whose.entityId !== c.person?.entityId ? forOf(it, whose) : it);
    if (parkedRow) {
      // Still parked on someone: the card is in Current (the page finds it there).
      if (row.state === "blocked" && toPerson(row.blockedOn)) return json(res, 200, { found: true, open: true, id: row.qitemId });
      // What became of it, as the mail promises ("If someone has already answered, the link shows what was decided"):
      // the answer that resumed the work is Core's resolve transition (marked human-decision-resolved; its note is the person's words, with
      // "; by …" appended when someone answered on another's ask), then the agent's own state and, once it closed, its result.
      const tr = await daemon(`/api/queue/${encodeURIComponent(row.qitemId)}/transitions`).catch(() => null);
      const hist = tr?.status === 200 ? (Array.isArray(tr.body) ? tr.body : Array.isArray(tr.body?.transitions) ? tr.body.transitions : []) : [];
      const resolved = [...hist].reverse().find((t) => t?.ownerNotificationKind === "human-decision-resolved" && typeof t.transitionNote === "string");
      const it = resolved ? await viewedItem(c, daemon, row) : null;
      if (it && resolved) {
        const words = resolved.transitionNote.replace(/; by [^;]*, on [^;]*'s (?:ask|update)$/, "").trim();   // only Core's own tail (asActor)
        const done = !OPEN.has(row.state), result = done && typeof row.resolution === "string" && row.resolution.trim() ? row.resolution.trim().slice(0, 600) : null;
        const agent = typeof row.destinationSession === "string" ? row.destinationSession : null;
        return json(res, 200, { found: true, item: { ...label(it), open: false, layer: "decided", readOnly: true, stream: c.stream(it.workstream),
          ask: { ...it.ask, recorded: { text: words, at: typeof resolved.ts === "string" ? resolved.ts : null, by: classify(resolved.actorSession, c.who), provenance: resolved.identityProvenance ?? null, reply: null } },
          resumed: { agent: agent ? classify(agent, c.who) : null, done, result, state: row.state, at: typeof row.tsUpdated === "string" ? row.tsUpdated : null } } });
      }
      if (!OPEN.has(row.state)) return json(res, 200, { found: true, closed: { at: typeof row.tsUpdated === "string" ? row.tsUpdated : null, state: row.state } });
      // Open, no longer parked on this person, and no answer of theirs recorded (the agent moved on by itself): not waiting on them. The page
      // says so in its own line ("isn't waiting on you any more · See it in Work"), never "still waiting on you".
      return json(res, 200, { found: false });
    }
    if (OPEN.has(row.state)) return json(res, 200, { found: true, open: true, id: row.qitemId });
    const it = await viewedItem(c, daemon, row);
    const decided = it && (it.ask?.recorded || it.delegatedDecision || (it.ask?.answers && Object.keys(it.ask.answers).length));
    if (decided) return json(res, 200, { found: true, item: { ...label(it), layer: "decided", readOnly: true, stream: c.stream(it.workstream) } });
    return json(res, 200, { found: true, closed: { at: typeof row.tsUpdated === "string" ? row.tsUpdated : null, state: row.state } });
  }

  if (req.method !== "POST") return false;
  let body; try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, why: "That request isn't JSON." }); }
  if (!body || typeof body !== "object") return json(res, 400, { ok: false, why: "That request isn't a JSON object." });
  // The view and the actor are split. Anyone admitted acts on any item, the pick or none: a write lands on the item's own row and is
  // recorded as the VERIFIED person (actorEntityId), or, for someone with no person of their own here, as the item's own person with who
  // acted beside it (writerFor, actedBy): "answered for <its person> by <who>". Never refused for want of a person or a pick.
  c.actor = actingAs(viewer, c); c.actedBy = actedByOf(viewer); c.door = viewer?.actorLocal === false;
  // A person the host named as the actor: a verified person, or on the local route the configured customer seat (the host sets
  // actorSession there). Their own answer, never the viewed person's.
  c.verified = !!(viewer && (viewer.actorEntityId || viewer.actorSession));

  // The page names the perspective it was showing (viewKey). If the selected person changed since, the page's Later and Declined would be
  // another person's: the view is stale, so it's redrawn instead (correctness, not a permission).
  if ((sub === "answer" || sub === "layer" || sub === "reply" || sub === "feedback") && (body.viewKey ?? null) !== (c.person?.entityId ?? null)) return json(res, 409, { ok: false, outcome: "changed", why: "Who you're viewing as changed since this page loaded, so nothing was done. This is the current view." });
  // An answer or a layer change changes what waits: the served read is dropped, so the next read is Core's.
  // What the write answered decides how the served read follows it (patched when certain, dropped otherwise).
  // The item a write answers with is the per-viewer copy, as the list's: a held reply's asker (read first, where it's a request row's) gets
  // only the wait, in a refusal, a replay or a success alike (CodeRabbit on #5747: a stale answer's 409 carried the held words).
  const viewed = async (/** @type {any} */ x) => { if (!x?.heldReply) return x;
    const copy = { ...x, heldReply: { ...x.heldReply } }; await heldAsker(daemon, copy, c.who, { left: 1, rows: new Map() }).catch(() => {}); return c.hideHeld(copy); };
  const said = { code: 0, obj: null }, told = async (r, code, obj) => {
    const o = obj && typeof obj === "object" && obj.item ? { ...obj, item: await viewed(obj.item) } : obj;
    said.code = code; said.obj = o; return json(r, code, o); };
  if (sub === "answer") {
    const r = await answer(c, body, { daemon, json: told, res });
    const o = said.obj, took = said.code === 200 && o?.ok === true;
    // "recorded"/"already" alone isn't completion. The item leaves the served read only when Core's read after the
    // write holds it closed. An "already" with the item still open at the revision the person answered changed nothing, so the served read
    // stays as it is. Anything else (partial, still open, unreadable after the write, unknown, changed) drops it, and Core's next read decides.
    if (took && ["recorded", "already"].includes(o.outcome) && o.item && o.item.open === false) patchWaiting(c, cfg, (items) => items.filter((i) => i.id !== body.id));
    else if (took && o.outcome === "already" && o.item?.open === true && o.item.revision === body.revision) { /* nothing changed in Core */ }
    else if (o?.outcome !== "refused" || o?.partlySent === true) forgetWaiting(c, cfg);
    return r;
  }
  if (sub === "reply") return reply(c, body, { daemon, json, res });
  if (sub === "feedback") return giveFeedback(c, body, { daemon, json, res });
  // A team-recovery card's Dismiss: anyone here hides it for everyone while its cause stays the same (recovery.mjs createConditionHistory).
  if (sub === "recovery-dismiss") {
    if (c.canWrite === false) return json(res, 403, { ok: false, why: "This Studio is read-only, so nothing was dismissed." });
    if (typeof body.id !== "string" || !body.id.startsWith("recovery:") || typeof args?.dismissRecovery !== "function") return json(res, 400, { ok: false, why: "That isn't a card Studio can dismiss." });
    const r = args.dismissRecovery(body.id, actorName(viewer, c));
    return json(res, r.ok ? 200 : 409, r);
  }
  if (sub === "layer") {
    const r = await setLayer(c, body, { daemon, json: told, res });
    // Later and Bring back are this view's own (each view takes its layers from its own record), so the team's served list stays. A Decline
    // Core took closed the ask for everyone: it leaves the served list.
    if (said.code === 200 && said.obj?.ok === true && said.obj?.record?.layer === "withdrawn" && said.obj?.tell?.told === true) patchWaiting(c, cfg, (items) => items.filter((i) => !(i.id === body.id && (i.machine ?? null) === (machineIn(body).machine ?? null))));
    return r; }
  if (sub === "workstreams" || sub === "workstreams/edit" || sub === "workstreams/retire") {
    // A workstream: a theme of work across missions, services, rigs and teams (lib/workstreams.mjs has the registry and the one rule for
    // which workstream a row is in). Create, edit and retire, by a person on the Workstreams page or by an agent asked to (the digests
    // skill's workstream verbs call these same routes). Who did it is recorded: the person, and the agent when one asked (by).
    // A paired machine's Press brings that machine's workstreams: they're changed there, never here (here would be a second list).
    const kept = keptOn(cfg);
    if (kept) { const name = await machineNameOf(daemon, kept.machine); return json(res, 409, { ok: false, why: `These workstreams are kept on ${name}, with its Press, so they're changed there: in its Studio, or by asking one of its agents.`, keptOn: { machine: kept.machine, name } }); }
    if (c.canWrite === false) return json(res, 403, { ok: false, why: "This Studio is read-only, so no workstream was changed." });
    const { id } = body;
    if (!(typeof id === "string" && STREAM.test(id) && id.length <= WS_LIMITS.id)) return json(res, 400, { ok: false, why: "A workstream id is lowercase letters, digits and - (at most 40)." });
    const cov = coversOf(body); if (cov.why) return json(res, 400, { ok: false, why: cov.why });
    const fl = fieldsOf(body); if (fl.why) return json(res, 400, { ok: false, why: fl.why });
    const by = typeof body.by === "string" && WS_SEAT.test(body.by) ? body.by : null;
    const stamp = { editedAt: new Date().toISOString(), editedBy: actorName(viewer, c), ...(by ? { askedBy: by } : {}) };
    let status = 409;
    if (sub === "workstreams/retire") {
      // Retired: it leaves the registry; its code is never used again, so its Needs you numbers stay its own. Rows tagged with it keep the tag.
      const r = await c.store.update("workstreams", (d) => {
        const list = Array.isArray(d.streams) ? d.streams : [], at = list.findIndex((s) => s?.id === id);
        if (at < 0) { status = 404; return { error: `There's no workstream ${id}.` }; }
        const gone = list[at];
        // Who retired it is kept beside the codes (the newest 200), as an edit keeps editedBy: the person, and the agent when one asked.
        const record = { id: gone.id, name: gone.name, code: gone.code, retiredAt: stamp.editedAt, retiredBy: stamp.editedBy, ...(stamp.askedBy ? { askedBy: stamp.askedBy } : {}) };
        return { data: { ...d, streams: list.filter((_, i) => i !== at), retiredCodes: [...new Set([...(d.retiredCodes ?? []), gone.code].filter(Boolean))],
          retired: [...(Array.isArray(d.retired) ? d.retired : []), record].slice(-200) }, result: { ...gone, retiredAt: stamp.editedAt, retiredBy: stamp.editedBy, ...(stamp.askedBy ? { askedBy: stamp.askedBy } : {}) } };
      });
      if (r.ok) publishStreams(cfg, c.store);   // the copy in this Studio's own Press, for a Studio showing it from another machine
      return json(res, r.ok ? 200 : status, r.ok ? { ok: true, retired: r.result } : { ok: false, why: r.why });
    }
    if (sub === "workstreams/edit") {
      // Changes only what's sent: the name, the lead, what it's about, and any list of what it covers (a list sent replaces that list; an
      // empty list clears it). Its id and code stay.
      if (body.code !== undefined) return json(res, 400, { ok: false, why: "A workstream's code doesn't change (its Needs you numbers use it)." });
      const r = await c.store.update("workstreams", (d) => {
        const list = Array.isArray(d.streams) ? d.streams : [], at = list.findIndex((s) => s?.id === id);
        if (at < 0) { status = 404; return { error: `There's no workstream ${id}.` }; }
        const cur = list[at], next = { ...cur, ...fl.fields, ...cov.covers };
        if (JSON.stringify(next) === JSON.stringify(cur)) return { data: null, result: cur };
        // askedBy names the agent that asked for THIS change: a person's own edit after an agent's leaves none.
        const { askedBy: _asked, ...rest } = next, s = { ...rest, ...stamp };
        return { data: { ...d, streams: list.map((x, i) => (i === at ? s : x)) }, result: s };
      });
      if (r.ok) publishStreams(cfg, c.store);
      return json(res, r.ok ? 200 : status, r.ok ? { ok: true, stream: r.result } : { ok: false, why: r.why });
    }
    const { code } = body;
    if (!fl.fields.name) return json(res, 400, { ok: false, why: "A workstream needs a short name, one line." });
    if (!(typeof code === "string" && /^[A-Z]{2,4}$/.test(code) && code !== "GEN")) return json(res, 400, { ok: false, why: "A workstream code is 2 to 4 capital letters (GEN is reserved)." });
    const r = await c.store.update("workstreams", (d) => {
      const list = Array.isArray(d.streams) ? d.streams : [];
      const same = list.find((s) => s.id === id);
      // Sending the same workstream again changes nothing; anything different is an edit (workstreams/edit), never a quiet overwrite.
      if (same) {
        const differs = same.code !== code || same.name !== fl.fields.name || Object.entries({ ...fl.fields, ...cov.covers }).some(([k, v]) => JSON.stringify(same[k] ?? (Array.isArray(v) ? [] : null)) !== JSON.stringify(v));
        return differs ? { error: `There's already a workstream ${same.name ?? id} (${same.code}) with the id ${id}. Open it and choose Edit to change it, or give this one another name.` } : { data: null, result: same };
      }
      if (list.some((s) => s.code === code) || (d.retiredCodes ?? []).includes(code)) return { error: `The code ${code} is taken (a workstream's, or a retired one's: codes are never reused). Type another code.` };
      const s = { id, name: fl.fields.name, code, coordinator: fl.fields.coordinator ?? null, ...(fl.fields.about ? { about: fl.fields.about } : {}), ...cov.covers, createdAt: stamp.editedAt, createdBy: stamp.editedBy, ...(by ? { askedBy: by } : {}) };
      return { data: { ...d, streams: [...list, s] }, result: s };
    });
    if (r.ok) publishStreams(cfg, c.store);
    return json(res, r.ok ? 200 : 409, r.ok ? { ok: true, stream: r.result } : { ok: false, why: r.why });
  }
  if (sub === "references") {
    const s = c.streams.find((x) => x.id === body.workstream);
    const code = body.workstream === null || body.workstream === undefined ? "GEN" : s?.code;
    if (!code) return json(res, 400, { ok: false, why: "That workstream isn't registered, so it has no code yet." });
    if (!c.referencesKnown) return json(res, 503, { ok: false, why: "References aren't available right now." });
    const r = await c.store.update("references", (m) => reserve(m, { code, requestKey: body.requestKey }));
    return json(res, r.ok ? 200 : 409, r.ok ? { ok: true, ref: r.result, tag: `ref:${r.result}` } : { ok: false, why: r.why });
  }
  return false;
}

/** Whether the revision the page drew is the item as it is now. The page drew another machine's row from the aggregate (Studio's own
 *  revision over what the person read); read there directly now (Core 0.7.29+), the same fields give the same revision, while the item
 *  carries Core's own. Answer and reply both check through this. */
const sawCurrent = (revision, it, now, machine) => (revision ?? null) === (it.revision ?? null)
  || (!!machine && now.direct === true && studioRevision(revision) && revision === remoteRevision({ ...now.row, decisionRevision: undefined }));
async function current(c, daemon, id, machine = null) {
  // A write reads the item whole (never one viewer's hidden copy): what it acts on is Core's ask, and who acts is recorded as themselves.
  if (machine) {
    // Another machine's row, read there through home's Core (its queue read-through, Core 0.7.29+): Core's own decision revision, so the
    // answer goes with expectedRevision and a retry or a second tab replays instead of writing twice; and its state once closed.
    const one = await remoteRow(daemon, machine, id);
    if (one.row) { const item = (c.rawItem ?? c.item)(one.row); if (item) return { row: one.row, item: Object.assign(item, { machine, revision: remoteRevision(one.row) }), direct: true }; }
    // An older home Core (no read-through for queue rows): its one read is the aggregate's, which lists open rows only. Not listed
    // while that machine answered: it's closed or gone there. That machine not answering: unknown.
    const agg = await readAggregate(daemon);
    if (agg.status !== 200 || !Array.isArray(agg.body?.items)) return { unknown: true };
    if (!(agg.body.hosts ?? []).some((h) => h?.hostId === machine && h.status === "ok")) return { unknown: true };
    const row = agg.body.items.find((x) => x?.hostId === machine && x?.qitemId === id);
    if (!row) return { gone: true, agg };
    const item = (c.rawItem ?? c.item)(row);
    // agg: the same read answers the action's 'is it this person's' check, never a second 5 s fan-out.
    return item ? { row, agg, item: Object.assign(item, { machine, revision: remoteRevision(row) }) } : { unknown: true };
  }
  const one = await daemon(`/api/queue/${encodeURIComponent(id)}`);
  if (one.status === 404) return { gone: true };
  if (one.status !== 200 || one.body?.qitemId !== id) return { unknown: true };
  return { row: one.body, item: (c.rawItem ?? c.item)(one.body) };
}

/** An older home Core refuses a queue path its read-through doesn't carry yet (it never reads its own queue for it). */
const olderRead = (r) => r?.status === 403 && r?.body?.error === "read_through_path_not_allowed";
/** One row on another machine through home's Core: { row } when that machine answered with this row, { older } on a Core without the
 *  read-through, else {} (unreadable now: the caller keeps its other read). */
async function remoteRow(daemon, machine, id) {
  const r = await daemon(`/api/queue/${encodeURIComponent(id)}?host=${encodeURIComponent(machine)}`).catch(() => null);
  if (olderRead(r)) return { older: true };
  const row = r?.status === 200 ? (r.body?.qitem ?? r.body?.item ?? r.body) : null;
  return row && row.qitemId === id ? { row } : {};
}
const SEAT_ADDR = /^[^\s@]{1,120}@[^\s@]{1,120}$/;
const CONTINUE_MAX = 5;
/** What the asker has on that machine about this ask: the rows it parked on it (its own work, held up until the answer: Core un-parks them
 *  when the ask closes and clears their blockedOn, so they're read BEFORE the answer goes), and the row that carried the answer back to it
 *  (Core's reply, tagged human-answer, replyTo the ask), whose state says whether the agent has picked it up. Core 0.7.29+ (read-through);
 *  { older } before, null when that machine can't be read now. */
export async function askerRows(daemon, machine, asker, askId, { heldOnly = false } = {}) {
  if (!SEAT_ADDR.test(asker ?? "")) return null;
  // The rows parked on the ask are read from the asker's BLOCKED rows only, so an older parked row isn't pushed out by newer work.
  const q = { destinationSession: asker, limit: "50", host: machine, ...(heldOnly ? { state: "blocked" } : {}) };
  const r = await daemon(`/api/queue/list?${new URLSearchParams(q)}`).catch(() => null);
  if (olderRead(r)) return { older: true };
  const b = r?.status === 200 ? r.body : null;
  const rows = Array.isArray(b) ? b : Array.isArray(b?.items) ? b.items : Array.isArray(b?.qitems) ? b.qitems : null;
  if (!rows) return null;
  const mine = rows.filter((x) => x && typeof x.qitemId === "string" && ID.test(x.qitemId) && x.destinationSession === asker);
  const held = mine.filter((x) => x.blockedOn === askId).slice(0, CONTINUE_MAX);
  const reply = mine.find((x) => x.replyTo === askId && Array.isArray(x.tags) && x.tags.includes("human-answer")) ?? null;
  return { rows: mine, held, reply };
}
/** One row as the answered card shows it: what it is and where it stands now (never its body). */
const glance = (x) => ({ id: x.qitemId, title: typeof x.summary === "string" && x.summary ? x.summary.slice(0, 200) : null, state: typeof x.state === "string" ? x.state : "unknown" });
/** After an answer on another machine: the asking agent, the row that took it the answer, and the work the ask was holding up, each as
 *  it stands there now. heldIds: the rows parked on the ask before it was answered. */
export async function continuation(daemon, machine, asker, askId, heldIds) {
  const now = await askerRows(daemon, machine, asker, askId);
  if (!now) return { machine, asker, unreadable: true };
  if (now.older) return { machine, asker, older: true };
  // Each held row by its own id (it may be older than the newest 50), at most CONTINUE_MAX.
  const byId = new Map(now.rows.map((x) => [x.qitemId, x]));
  const held = await Promise.all(heldIds.slice(0, CONTINUE_MAX).map(async (h) => byId.get(h) ?? (await remoteRow(daemon, machine, h)).row ?? null));
  return { machine, asker, reply: now.reply ? glance(now.reply) : null, held: held.filter((x) => x && x.destinationSession === asker).map(glance) };
}

export const REMOTE_DECIDED_MAX = 50;   // another machine's answers kept per person, newest first
const closedRead = new Map();   // this Studio + "<machine>/<id>" -> { at, row }: another machine's closed rows read back for Decided
const CLOSED_ROW = new Set(["done", "canceled", "failed", "denied", "handed-off"]);
/** Studio's note of an answer recorded on another machine (Decided reads it back there). */
async function keepRemoteDecided(c, rec) {
  if (!c.store?.writable || !c.person) return;   // Decided is a person's view: nobody viewed, nobody's Decided to keep it in
  await c.store.update("attention", (d) => {
    const all = { ...(d.remoteDecided ?? {}) }, mine = { ...(all[c.person.entityId] ?? {}) };
    mine[itemKey(rec.id, rec.machine)] = { ...rec, at: new Date().toISOString() };
    const keep = Object.entries(mine).sort((x, y) => String(y[1].at ?? "").localeCompare(String(x[1].at ?? ""))).slice(0, REMOTE_DECIDED_MAX);
    all[c.person.entityId] = Object.fromEntries(keep);
    return { data: { ...d, remoteDecided: all }, result: null };
  });
}
/** The person's answers on other machines for Decided: each read back on its machine (Core's own recorded answer), else Studio's note.
 *  @returns {Promise<any[]>} */
async function remoteDecidedItems(c, daemon, since, cfg = null) {
  const r = c.store?.read?.("attention"), mine = r?.ok ? r.data?.remoteDecided?.[c.person.entityId] ?? {} : {};
  const recs = Object.values(mine).filter((v) => v && typeof v.machine === "string" && HOST_ID.test(v.machine) && ID.test(v.id ?? "")
    && (!since?.updatedSince || String(v.at ?? "") >= since.updatedSince)).slice(0, REMOTE_DECIDED_MAX);
  if (!recs.length) return [];
  const names = machinesPlace.names(daemon), me = personAddress(c.person);
  let k = 0; const out = new Array(recs.length);
  await Promise.all(Array.from({ length: Math.min(8, recs.length) }, async () => {
    for (;;) {
      const at = k++; if (at >= recs.length) return;
      const v = recs[at], ck = [cfg?.dataDir, cfg?.daemon, c.daemonId, v.machine, v.id].map((x) => x ?? "").join("\n"), hit = closedRead.get(ck);
      const one = hit && Date.now() - hit.at < FOLLOW_TTL ? { row: hit.row } : await remoteRow(daemon, v.machine, v.id);
      // A closed row doesn't change: kept (bounded), so Decided doesn't read every answer again on each visit.
      if (!hit && one.row && CLOSED_ROW.has(one.row.state)) { closedRead.set(ck, { at: Date.now(), row: one.row }); if (closedRead.size > FOLLOW_KEEP) closedRead.delete(closedRead.keys().next().value); }
      const row = one.row && one.row.destinationSession === me ? one.row
        : { qitemId: v.id, summary: v.title || "(no summary)", state: "done", destinationSession: me, sourceSession: typeof v.from === "string" ? v.from : null,
          tags: [], tsUpdated: v.at ?? null, humanIntent: "decision", answers: typeof v.words === "string" && v.words ? [{ text: v.words, at: v.at ?? null, by: SEAT_ADDR.test(v.by ?? "") ? v.by : me }] : [] };
      const i = c.item(row); if (!i) continue;
      if (i.from?.kind === "unknown" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(i.from.address ?? "")) i.from = { ...i.from, kind: "agent", name: i.from.address.split("@")[0] };
      const held = Array.isArray(v.held) ? v.held.filter((h) => typeof h === "string" && ID.test(h)) : [];
      out[at] = { ...i, machine: v.machine, machineName: names.get(v.machine) ?? UNNAMED_MACHINE, stream: c.stream(i.workstream), ...(one.row ? {} : { unreadNow: true }),
        ...(typeof v.from === "string" ? { workAt: { machine: v.machine, seat: v.from, item: held[0] ?? null } } : {}) };
    }
  }));
  return out.filter(Boolean);
}

/** Why an answer to a closed item wasn't sent, in the person's words. */
export function closedWhy(it) {
  if (it?.canceled) return "This was canceled, so your answer wasn't sent.";
  if (it?.ask?.recorded || Object.keys(it?.ask?.answers ?? {}).length) return "This was already answered, so your answer wasn't sent.";
  return `This is ${it?.stateWords?.toLowerCase() ?? "closed"} now, so your answer wasn't sent.`;
}
/** A closed queue ask's recorded answer, for the page's "Already answered" card: when, and the words given. Core doesn't say where a queue
 *  ask was answered (another tab, Slack, a terminal, someone else), so its place is "elsewhere". None for a canceled item. @param {any} it */
export function recordedAnswerOf(it) {
  const r = it && !it.canceled ? it.ask?.recorded : null;
  return r && typeof r.text === "string" && r.text.trim() ? { place: "elsewhere", at: typeof r.at === "string" && r.at ? r.at : null, words: r.text } : null;
}
/** Whether this person's own words on a seat's permission prompt in their conversation went to that conversation's agent to judge, from
 *  Core's card for the prompt (openedAttention: answeredAs "words"). A card that couldn't be read (undefined) counts as judging, so retried
 *  words never read as a decision, or as sent to the seat that asked. */
const judgedWords = (/** @type {any} */ card) => card === undefined || card?.answered?.answeredAs === "words";
/** The receipt of this person's answer that landed, and its line in Your replies: one rule for a first send and for a retry or check that
 *  finds it landed (Core's item closed holding it), so they say the same. Nothing is sent from here: a retry only confirms what the first
 *  send did. judging: Core passed the words on to the agent the person was talking to (said so, toConversation, never as the seat that
 *  asked); notNotified: that agent wasn't notified (its held messages were full). row: Core's row as it is now, for a runner's permission
 *  request Core handed to its receiving agent (passedOn: it went to that agent to decide or judge). reply: the person's own words on a
 *  team's ordinary question, one of their replies (Your replies), kept once per operation; a failure to keep it changes nothing. */
/** A context repair card's outcome after the answer, as Core recorded it on the repair (Core applies an Accept while it records the
 *  answer): fixed, changed but still found, or not applied with Core's reason. Null for any other card, a card on another machine, or an
 *  answer that applied nothing (Not now). */
export async function repairReceipt(daemon, row, machine) {
  const tag = !machine && Array.isArray(row?.tags) ? row.tags.find((t) => typeof t === "string" && /^context-repair:[0-9a-f]{16}$/.test(t)) : null;
  if (!tag || typeof daemon !== "function") return null;
  // Only an Accept applies anything; Not now (or an answer this read can't see as Accept) gets no receipt.
  const picked = row?.humanAnswers?.repair ?? row?.ask?.answers?.repair ?? null;
  if (picked !== null && picked !== "accept") return null;
  const id = tag.slice("context-repair:".length);
  // The apply runs as Core records the answer; a short second look covers a read that lands just before its record is written.
  for (let i = 0; i < 3; i++) {
    const r = await daemon(`/api/context/repairs/${id}`).catch(() => null);
    const rep = r?.status === 200 ? r.body : null;
    if (!rep) return null;
    const seat = typeof rep.session === "string" ? rep.session : null;
    const base = { id, seat, file: typeof rep.file === "string" ? rep.file.split("/").at(-1) : null, line: rep.line ?? null, after: typeof rep.after === "string" ? rep.after.trim() : null };
    // A refusal from an earlier card for the same repair isn't this answer's: only a fresh one counts. With both fresh, the newer is this answer's.
    const appliedAt = rep.applied ? Date.parse(rep.applied.at ?? "") : NaN, refusedAt = rep.refused?.message ? Date.parse(rep.refused.at ?? "") : NaN;
    const freshApplied = Date.now() - appliedAt < 60_000, freshRefused = Date.now() - refusedAt < 60_000;
    if (freshApplied && !(freshRefused && refusedAt > appliedAt)) return { ...base, outcome: rep.applied.gone ? "fixed" : "changed" };
    if (freshRefused) return { ...base, outcome: "refused", why: rep.refused.message, ...(typeof rep.refused.code === "string" ? { code: rep.refused.code } : {}) };
    if (i < 2) await new Promise((ok) => setTimeout(ok, 150));
  }
  return null;
}
async function landedReceipt(c, { id, it, row, convo, machine, judging, notNotified, reply, operationId, daemon }) {
  const passedTo = !machine && !judging && Array.isArray(row?.tags) && row.tags.includes("runner-permission")
    && (row.state === "handed-off" || (row.state === "done" && row.closureReason === "handed_off_to"))
    && typeof row.handedOffTo === "string" && row.handedOffTo ? row.handedOffTo : null;
  if (reply && c.store.writable) {
    const pid = pidOf(c), rec = { id, kind: "answer", fingerprint: crypto.createHash("sha256").update(JSON.stringify([id, reply])).digest("hex"),
      title: it?.title ?? null, preview: reply.slice(0, 140), at: new Date().toISOString(), ...(machine ? { machine } : {}) };
    await c.store.update("sent", (d) => {
      const byPerson = { ...(d.byPerson ?? {}) }, mine = { ...(byPerson[pid] ?? {}) };
      if (mine[operationId]) return { data: d, result: null };
      mine[operationId] = rec; byPerson[pid] = mine;
      return { data: { ...d, byPerson }, result: null };
    }).catch(() => null);
  }
  const repair = await repairReceipt(daemon, row ?? it, machine);
  // OpenRig's own asks (a context repair) aren't "sent" anywhere a person knows: the receipt says what happened instead.
  const to = judging ? null : passedTo ?? (convo ? it?.asker?.address : null) ?? it?.from?.address ?? null;
  return { sentTo: to === OPENRIG_SENDER ? null : to, ...(repair ? { repair } : {}),
    ...(judging ? { toConversation: true, ...(notNotified ? { notNotified: true } : {}) } : {}), ...(passedTo ? { passedOn: true } : {}) };
}
/** "Already done": the words Core records for a card whose work got done another way, and the asker reads as the answer. */
export const ALREADY_DONE_WORDS = "Already done.";
/** Whether the only change since the page drew the card is steps marked done: every answer it drew (body.seen) is still Core's, at least
 *  one step is done that wasn't, and nothing else is new. Only then is a step's tick taken at Core's current revision. A relay that
 *  answered or corrected a question moves Core's revision without a new step's done (Studio may not even see it), so the tick then keeps
 *  the exact-revision check and a stale card is refused (CodeRabbit A on #5538). No seen (an older page): never.
 *  @param {any} seen @param {any} it */
const sameAnswer = (/** @type {any} */ a, /** @type {any} */ b) => a === b || (a !== null && b !== null && typeof a === "object" && typeof b === "object" && canonical(a) === canonical(b));
/** JSON with every object's keys in order, so two copies of one answer compare equal however their keys were written. @param {any} v @returns {string} */
const canonical = (v) => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v) ?? "null";
const sinceSeen = (seen, it) => {
  if (!seen || typeof seen !== "object" || Array.isArray(seen)) return false;
  const now = it?.ask?.answers ?? {}, qs = it?.ask?.questions ?? [];
  // By content: a typed answer is an object, and the page's copy of it is never the same object as Core's (CodeRabbit on #5538).
  for (const [q, o] of Object.entries(seen)) if (!sameAnswer(now[q], o)) return false;
  let grew = false;
  for (const [q, o] of Object.entries(now)) {
    if (Object.hasOwn(seen, q)) continue;
    if (!(o === "done" && isStepQuestion(qs.find((/** @type {any} */ x) => x.id === q)))) return false;
    grew = true;
  }
  return grew;
};
/** An ask whose every question holds an answer but which is still open: Core saved the set and its return didn't finish. @param {any} it */
const completeOpen = (it) => !!it?.open && (it.ask?.questions ?? []).length > 0 && (it.ask?.questions ?? []).every((/** @type {any} */ q) => (it.ask?.answers ?? {})[q.id] != null);
/** A step: a question its asker files with an option of id "done", ticked on its own in Needs you. */
const isStepQuestion = (/** @type {any} */ q) => Array.isArray(q?.options) && q.options.some((/** @type {any} */ o) => o?.id === "done");
/** An ask of steps only isn't a decision, so its answers write no Decisions record. @param {any} it */
const stepsOnly = (it) => { const qs = it?.ask?.questions ?? []; return qs.length > 0 && qs.every(isStepQuestion); };
async function answer(c, body, { daemon, json, res }) {
  const { id, revision, operationId } = body;
  // Already done answers the whole ask with these words, whatever else the page sent: never a pick, never other words. It isn't a
  // decision, so it writes no Decisions record.
  const alreadyDone = body.already === true;
  const choices = alreadyDone ? undefined : body.choices, text = alreadyDone ? ALREADY_DONE_WORDS : body.text;
  const textFor = alreadyDone ? undefined : body.textFor;
  if (!(typeof id === "string" && ID.test(id))) return json(res, 400, { ok: false, why: "Which item?" });
  // The person's words beside their pick (textFor: the question they're for). Core holds an option OR words per question, so the words
  // answer that question, after its pick's label when it has one ("Change: <words>"): typed words are never dropped from an answer.
  const wordsFor = typeof textFor === "string" && textFor ? textFor : null;
  if (wordsFor !== null && !(typeof text === "string" && text.trim() && text.length <= 4000)) return json(res, 400, { ok: false, outcome: "refused", why: "Write your answer first." });
  if (!(typeof operationId === "string" && OP.test(operationId))) return json(res, 400, { ok: false, why: "An answer needs its operation id." });
  if (typeof daemon.post !== "function") return json(res, 503, { ok: false, outcome: "refused", why: "Answering isn't set up on this machine." });
  // An item on another of the person's machines names it; the answer is forwarded there by home's Core (hostId).
  const mm = machineIn(body); if (!mm.ok) return json(res, 400, { ok: false, why: "Which machine?" });
  const machine = mm.machine;
  const now = await current(c, daemon, id, machine);
  if (now.gone) return json(res, 404, { ok: false, outcome: "gone", why: "This item isn't there any more." });
  // Read before anything is sent: nothing went, so it's a definite "not sent", never "not confirmed".
  if (now.unknown) return json(res, 503, { ok: false, outcome: "unread", why: "This item couldn't be read, so nothing was sent. Try again in a moment." });
  const it = now.item;
  // A CLOSED item addressed to a person comes back 'changed' with the item, whoever closed it: an answer that already landed (a
  // re-send after an unconfirmed one, a second tab), another answer, or a withdrawal. The page then tells them apart (holdsAnswer) and
  // keeps the person's words when they weren't sent. Without this, the waiting-list check below answered every closed item "This isn't
  // waiting on you", so a landed answer never confirmed and a canceled ask's words disappeared with its card.
  // The words this answer would record (Core records an option as its label), to tell this answer landing from another one.
  const firstChoice = choices && typeof choices === "object" && !Array.isArray(choices) ? Object.entries(choices)[0] : null;
  const sentWords = typeof text === "string" && text.trim() ? text.trim()
    : firstChoice ? it.ask?.questions?.find((q) => q.id === firstChoice[0])?.options.find((o) => o.id === firstChoice[1])?.label ?? null : null;
  // A question in parts settles with the whole set, one "<question>: <option label>" line per part, as a person's ask writes it.
  const wordsQ = wordsFor !== null ? it.ask?.questions?.find((q) => q.id === wordsFor) ?? null : null;
  const wordsLabel = wordsQ && choices && typeof choices === "object" ? wordsQ.options.find((o) => o.id === choices[wordsFor])?.label ?? null : null;
  const forWords = wordsQ ? (wordsLabel ? `${wordsLabel}: ${String(text).trim()}` : String(text).trim()) : null;
  const setWords = choices && typeof choices === "object" && !Array.isArray(choices) ? (it.ask?.questions ?? []).map((q) => {
    // Core's own line for typed words on a question (work-rules formatHumanAnswers).
    if (wordsQ && q.id === wordsFor) return `Typed reply to ${JSON.stringify(q.question)}: ${forWords}`;
    const o = choices[q.id] ?? it.ask?.answers?.[q.id]; const label = q.options.find((x) => x.id === o)?.label;
    return label ? `${q.question}: ${label}` : null; }).filter(Boolean).join("\n") : "";
  const toPerson = typeof now.row?.destinationSession === "string" && (PERSON_ADDR.test(now.row.destinationSession) || now.row.destinationSession === personAddress(c.person));
  // The person's own words on a team's ordinary question (never a permission prompt's, which stay on their own path): one of their replies
  // once it lands.
  const replyWords = typeof text === "string" && text.trim() && !(Array.isArray(now.row?.tags) && now.row.tags.includes("runner-permission")) ? text.trim() : null;
  if (toPerson && !it.open) {
    // A closed ask holding THIS person's answer: an earlier unconfirmed send that landed (a retry, or the page's check). Its receipt is
    // the first send's (landedReceipt). Another machine's is also kept for Decided and says what happened next there, as a recorded
    // answer does (its held work was un-parked already, so only the agent's answer row is found).
    const rec = it.ask?.recorded, by = rec?.by;
    const landedMine = (!machine || now.direct === true) && typeof rec?.text === "string" && (rec.text === sentWords || (!!setWords && rec.text === setWords) || (forWords !== null && rec.text === forWords))
      && (by?.kind === "you" || by?.address === c.actor || by?.address === personAddress(c.person));
    const mine = !!machine && landedMine;
    const receipt = landedMine ? await landedReceipt(c, { id, it, row: now.row, convo: false, machine, judging: false, notNotified: false, reply: replyWords, operationId, daemon }) : null;
    const asker = mine && typeof now.row?.sourceSession === "string" ? now.row.sourceSession : null;
    const next = asker ? await continuation(daemon, machine, asker, id, []) : null;
    if (mine) await keepRemoteDecided(c, { machine, id, title: it.title ?? null, from: asker, words: rec.text, held: [], by: typeof by?.address === "string" ? by.address : c.actor }).catch(() => null);
    // An answered one also carries its recorded answer (already), so a second tab's answer reads "Already answered", with the words given;
    // the page tells this person's own landed answer apart first (holdsAnswer), so both can go.
    const was = recordedAnswerOf(it);
    return json(res, 409, { ok: false, outcome: "changed", why: closedWhy(it), item: it, ...(was ? { already: was } : {}), ...(receipt ?? {}),
      ...(next ? { next: { ...next, machineName: machinesPlace.names(daemon).get(machine) ?? null } } : {}) });
  }
  let sentAs = /** @type {string | null} */ (null);   // the actor this answer was sent as (Core's answerAs, or the request's own)
  /** A conversation question already answered (Core's answered, or its 409's answeredIn): this very answer landing reads as "already",
   *  with the first send's receipt (landedReceipt: where the words went, whether their agent was notified, and its place in Your replies);
   *  any other answer, in the conversation or by someone else, is "Already answered in …", with its words; nothing was sent.
   *  row: Core's row now; card: Core's card for it, when it's been read already. */
  const settled = async (/** @type {any} */ item, /** @type {any} */ was, /** @type {string | null} */ by, /** @type {any} */ row, /** @type {boolean} */ isConvo, /** @type {any} */ card = undefined) => {
    // The actor this answer went as (Core's answerAs when it was used), else, before a send, the one it would go as.
    const me = by !== null && (by === sentAs || by === c.actor || (!c.verified && by === personAddress(c.person)));
    const mineLanded = was.place === "studio" && me && ((sentWords !== null && was.words === sentWords) || (!!setWords && was.words === setWords) || (forWords !== null && was.words === forWords));
    if (!mineLanded) return json(res, 409, { ok: false, outcome: "changed", why: "This was already answered, so your answer wasn't sent.", already: was, item });
    // Words on a seat's permission prompt in the person's conversation: Core's card says whether they went to its agent to judge.
    const judgeable = isConvo && !machine && typeof text === "string" && !!text.trim() && Array.isArray(row?.tags) && row.tags.includes("runner-permission");
    const seen = judgeable ? card ?? await openedAttention(c, daemon, id).catch(() => undefined) : null;
    const judging = judgeable && judgedWords(seen);
    const receipt = await landedReceipt(c, { id, it: item ?? it, row, convo: isConvo, machine, judging, notNotified: judging && seen?.answered?.notNotified === true, reply: replyWords, operationId, daemon });
    return json(res, 200, { ok: true, outcome: "already", item, ...receipt });
  };
  // A question from the person's own conversation that's closed: answered (where, when, the words, from Core's own item), or ended
  // another way (withdrawn, expired), which reads as today's closed card.
  if (!machine && !it.open && now.row?.humanIntent === "decision") {
    const a = await openedAttention(c, daemon, id);
    if (a?.askedIn === "conversation") {
      asConversationAsk(it, a, c.who, now.row);
      return it.answeredIn ? settled(it, it.answeredIn, typeof a.answered?.by === "string" ? a.answered.by : null, now.row, true, a)
        : json(res, 409, { ok: false, outcome: "changed", why: closedWhy(it), item: it });
    }
  }
  // Any open ask on this Studio, anyone's (the team's list, home or the machine it's on): found by id and machine, answered at the
  // revision the person read. A parked item is an agent's row waiting on someone, which has no answer of its own here: its card's reply is
  // the answer (said as advice, not refused as a permission).
  const w = await oneAsk(c, daemon, id, machine, now);
  const mine = w.item;
  const convo = mine?.askedIn === "conversation";
  if (convo) { Object.assign(it, { askedIn: mine.askedIn, assignee: mine.assignee, asker: mine.asker, answerAs: mine.answerAs, inTerminal: mine.inTerminal, stateWords: mine.stateWords });
    delete it.answeredFor; for (const r of [it.ask?.recorded, it.delegatedDecision]) if (r?.by?.kind === "conversation") r.by = null; }
  if (convo && it.inTerminal) return json(res, 409, { ok: false, outcome: "refused", why: `Answer this in ${whoName(it.asker)}'s terminal, or in your conversation with it.` });
  if (!mine) return w.known ? json(res, 409, { ok: false, outcome: "changed", why: "This isn't waiting on anyone now, so your answer wasn't sent.", item: it })
    : json(res, 503, { ok: false, outcome: "unread", why: "What's waiting couldn't be read, so nothing was sent. Try again in a moment." });
  // A held reply's asker answers like anyone: the answer goes to the agent holding the reply, recorded as the verified actor (never the view
  // pick), and that agent decides under its owner's approval. Their list shows them only the wait (viewOfTeam's hideHeld).
  if (mine.parked) return json(res, 409, { ok: false, outcome: "refused", why: `This is ${whoName(mine.assignee)}'s own work, waiting on an answer. Reply on this card, or in ${whoName(mine.assignee)}'s conversation.` });
  if (!it.open) return json(res, 409, { ok: false, outcome: "changed", why: `This is ${it.stateWords?.toLowerCase() ?? "closed"} now.`, item: it });
  if (it.ask.intent === "update") return json(res, 409, { ok: false, outcome: "refused", why: "This is an update; it doesn't take an answer." });
  if (!it.revision) return json(res, 409, { ok: false, outcome: "refused", why: `This item can't be answered here. Ask ${it.from?.name ?? "who sent it"} about it instead.` });
  // The page drew another machine's ask from the aggregate (Studio's own revision over what the person read); read there directly now,
  // the same fields give the same revision, so it still says whether they saw it as it is, and Core's own goes with the answer.
  // Everything this answer would send, already held by Core as exactly this: the person's own answer landed (an unconfirmed send, then a
  // retry at the revision it first read, which that answer changed). A part with questions still open is confirmed without another
  // write. A complete set the ask still holds open didn't reach its asker yet, so the same answer goes again for Core to finish it.
  const qsAll = it.ask?.questions ?? [], held = it.ask?.answers ?? {};
  const picksIn = choices && typeof choices === "object" && !Array.isArray(choices) ? Object.entries(choices).filter(([q]) => q !== wordsFor) : [];
  const landed = (picksIn.length > 0 || wordsFor !== null) && picksIn.every(([q, o]) => held[q] === o)
    && (wordsFor === null || (typeof held[wordsFor]?.text === "string" && held[wordsFor].text.trim() === forWords));
  const setComplete = qsAll.length > 0 && qsAll.every((q) => held[q.id] != null);
  if (landed && it.open && !setComplete) return json(res, 200, { ok: true, outcome: "already", item: it, sentTo: it.from?.address ?? null });
  const finishReturn = landed && it.open && setComplete;
  // A step's own Done answers only that step, so it's taken at Core's current revision while the ask reads as the person saw it (its
  // shape: title, words, questions; CodeRabbit A1 on #5538): two steps ticked one after the other, both sent at the revision the page
  // read, both land. A tick whose shape isn't the ask's now, or that sends none (the Conversation card), keeps the revision check: it's
  // refused when Core's revision moved (the body, questions, answers or evidence changed), and taken when only the title or detail did.
  // A step Core already holds as done (an earlier tick whose answer was lost, found by the page's check: A4) is that
  // tick landed, never "changed". Any other answer at a stale revision is refused.
  const picked = choices && typeof choices === "object" && !Array.isArray(choices) ? Object.entries(choices) : [];
  const stepPick = !(typeof text === "string" && text.trim()) && picked.length === 1 && picked[0][1] === "done"
    ? (it.ask?.questions ?? []).find((/** @type {any} */ q) => q.id === picked[0][0] && isStepQuestion(q)) ?? null : null;
  // A step's tick on the ask the person saw: it's retried at Core's revision when another tick lands first (below).
  const stepShaped = !!stepPick && typeof body.shape === "string" && body.shape === it.shape;
  const stepQ = stepShaped && sinceSeen(body.seen, it) ? stepPick : null;
  const stepTick = !!stepQ && ((it.ask?.answers ?? {})[stepQ.id] == null || (it.ask?.answers ?? {})[stepQ.id] === "done");
  if (!finishReturn && !stepTick && !sawCurrent(revision, it, now, machine)) return json(res, 409, { ok: false, outcome: "changed", why: "This changed since you opened it, so your answer wasn't sent. Read it again, then answer.", item: it });
  // Core's actor for a conversation question (the view person) answers it, unless the request carries a verified person of its own
  // (a verified person answers as themselves). Anyone else answers as the card's person, recorded with who they are.
  const actor = convo && mine.answerAs && !c.verified ? mine.answerAs : writerFor(c, mine);
  const calls = [];
  if (wordsFor !== null) {
    if (!wordsQ) return json(res, 400, { ok: false, outcome: "refused", why: "That question isn't one this item asks." });
    // Checked before anything is sent: words for a question that's answered already would go nowhere, so nothing goes and they stay.
    // These very words already there are this answer landing (a re-send after an unconfirmed one): not sent again, never a refusal.
    const stored = (it.ask.answers ?? {})[wordsFor];
    if (stored != null && !(typeof stored === "object" && typeof stored.text === "string" && stored.text.trim() === forWords))
      return json(res, 409, { ok: false, outcome: "refused", why: "That question has an answer already, so nothing was sent. Your words are still here." });
  }
  if ((choices && typeof choices === "object" && !Array.isArray(choices) && Object.keys(choices).length) || wordsFor !== null) {
    const qs = it.ask.questions ?? [], answered = it.ask.answers ?? {};
    for (const [qid, oid] of Object.entries(choices && typeof choices === "object" && !Array.isArray(choices) ? choices : {})) {
      const q = qs.find((x) => x.id === qid);
      if (!q || !q.options.some((o) => o.id === oid)) return json(res, 400, { ok: false, outcome: "refused", why: "That option isn't one this item offers." });
      // A question Core already holds an answer for isn't sent again; the words' question goes as words, last, below.
      if (answered[qid] !== undefined || qid === wordsFor) continue;
      calls.push({ questionId: qid, optionId: oid, op: `${operationId}-${qid}` });
    }
    // Last, so they complete the set when the picks leave only their question open (the ask then returns to its asker with all of it).
    if (wordsFor !== null && (it.ask.answers ?? {})[wordsFor] == null) calls.push({ questionId: wordsFor, decision: forWords, op: `${operationId}-${wordsFor}` });
    // A step's tick Core already holds, on an ask whose every question holds an answer but which is still open: Core saved the set and its
    // return didn't finish. Core's own resume (an answer with no choice) sends exactly those answers, so that's what goes (CodeRabbit D
    // on #5538), never a success on the stored choice alone.
    // On the shape match, not on what's new since the page drew it: a tick whose seen is already Core's whole set resumes it too.
    if (!calls.length && stepShaped && answered[stepPick.id] === "done" && completeOpen(it)) calls.push({ op: `${operationId}-resume`, resume: true });
    // Any other answer Core holds as exactly this on a complete set still open: the same answer goes again for Core to finish it.
    else if (!calls.length && finishReturn) {
      const [q, o] = picksIn.at(-1) ?? [];
      calls.push(wordsFor !== null ? { questionId: wordsFor, decision: forWords, op: `${operationId}-${wordsFor}` } : { questionId: q, optionId: o, op: `${operationId}-${q}` });
    }
    if (!calls.length) return json(res, 200, { ok: true, outcome: "already", item: it, sentTo: it.from?.address ?? null });
  } else if (typeof text === "string" && text.trim() && text.length <= 4000) {
    // The person's own words answer the whole ask. Since Core 0.7.28 typed words on an ask with several questions answer only the first
    // and keep it open unless closeAsk says otherwise; an older Core closes it with them anyway and ignores the field.
    calls.push({ decision: text.trim(), op: operationId, ...((it.ask?.questions?.length ?? 0) > 1 ? { closeAsk: true } : {}) });
  }
  else return json(res, 400, { ok: false, outcome: "refused", why: "Choose an option or write an answer." });
  sentAs = actor;
  // Another machine's ask: the asker's own work parked on it, read before the answer un-parks it (Core clears blockedOn then).
  const askerAddr = machine && typeof now.row?.sourceSession === "string" ? now.row.sourceSession : null;
  const before = askerAddr ? await askerRows(daemon, machine, askerAddr, id, { heldOnly: true }) : null;
  const heldIds = (before?.held ?? []).map((x) => x.qitemId);

  let rev = it.revision, last = null, tries = 0, fresh = /** @type {any} */ (null);
  for (let k = 0; k < calls.length; k++) {
    const call = calls[k];
    const { op, resume: _resume, ...rest } = call;
    // A later part goes only to a question still open on the read just taken: an answer given there in between (another tab) is never
    // written over, and the rest stops, saying so.
    if (fresh && call.questionId && fresh.ask?.answers?.[call.questionId] != null) return json(res, 409, { ok: false, outcome: "refused", partlySent: true,
      why: `Part of your answer was recorded; ${fresh.ask?.questions?.find((/** @type {any} */ q) => q.id === call.questionId)?.question ?? "one question"} has an answer already, so the rest wasn't sent.${typeof call.decision === "string" ? " Your words are still here." : ""}`, item: fresh });
    // Studio's own revision for another machine's row was checked just above against a fresh read; Core can't check it, so it isn't sent.
    const r = relayed(await daemon.post("/api/mission-control/action", { verb: "answer", qitemId: id, actorSession: actor, ...(studioRevision(rev) ? {} : { expectedRevision: rev }), auditNotes: { operationId: op, ...(c.actedBy ? { actedBy: c.actedBy } : {}) }, ...rest, ...(machine ? { hostId: machine } : {}) }), machine, machine ? machinesPlace.names(daemon).get(machine) ?? null : null);
    if (r.status === 0 || r.status >= 500 || r.status === undefined) {
      // A timeout after sending: it may have been recorded. Never "Decided".
      return json(res, 200, { ok: false, outcome: "unknown", why: "Your answer isn't confirmed. Check the item before answering again." });
    }
    if (r.status === 409 && stepShaped && call.questionId && tries < 3) {
      const again = await current(c, daemon, id, machine);
      const ai = again.item, a = ai?.ask?.answers?.[call.questionId];
      if (ai?.open && ai.shape === it.shape && sinceSeen(body.seen, ai) && (a == null || a === "done")) {
        tries++;
        if (a === "done") {
          // Another tick stored it. If that completed the set and its return didn't finish, Core's resume closes it (CodeRabbit on #5538).
          if (completeOpen(ai) && !calls.some((x) => x.resume)) { calls.push({ op: `${operationId}-resume`, resume: true }); rev = ai.revision; continue; }
          last = { answer: { outcome: "recorded" } }; continue;
        }
        rev = ai.revision; k--; continue;   // the same tick again, at the revision Core holds now
      }
    }
    if (r.status === 409) {
      const again = await current(c, daemon, id, machine);
      // A second answer to a conversation question: Core says where, when and with what words the first was given.
      const was = r.body?.error === "qitem_already_terminal" && typeof r.body.answeredIn === "string"
        ? answeredOf({ place: r.body.answeredIn, by: r.body.answeredBy, at: r.body.answeredAt, words: r.body.words }, c.who) : null;
      if (was) return settled(convo && again.item ? asConversationAsk(again.item, { asker: it.asker?.address }, c.who, again.row) : again.item ?? null, was, typeof r.body.answeredBy === "string" ? r.body.answeredBy : null,
        again.row ?? now.row, convo);
      // Any other 409 on a conversation question: the item as the person's card, never with the conversation's id.
      const item = convo && again.item ? asConversationAsk(again.item, { asker: it.asker?.address }, c.who, again.row) : again.item ?? null;
      // A seat's permission prompt that ended before this pick reached it (answered or ended in its terminal, past its hook's window, or a
      // restart): Core recorded and sent nothing. Said plainly, with the way that may still work (its terminal); never a silent no-op.
      if (r.body?.error === "prompt_ended") return json(res, 409, { ok: false, outcome: "ended", why: promptEndedWhy(whoName(it.asker)), item,
        ...(typeof it.asker?.address === "string" && it.asker.address ? { terminalOf: it.asker.address } : {}) });
      return json(res, 409, { ok: false, outcome: "changed", why: why(r.body) ?? "This changed since you opened it, so your answer wasn't sent. Read it again, then answer.", item });
    }
    // A permission prompt answered here takes one of its options, or a plain yes or no, as the person's own answer; a current Core sends
    // other words to the agent they were talking to, to judge against the action. An older Core refuses them (answer_not_recorded, reason
    // words_need_judging): nothing was recorded or sent.
    if (r.status === 400 && r.body?.reason === "words_need_judging") return json(res, 400, { ok: false, outcome: "refused", why: wordsNeedJudgingWhy(whoName(it.asker)) });
    // A refusal after an earlier question was taken still changed the item, so it says so (and the served read is dropped).
    if (r.status >= 400) return json(res, r.status === 403 ? 403 : 400, { ok: false, outcome: "refused", why: (last ? "Part of your answer was recorded; the rest wasn't taken: " : "") + (why(r.body) ?? "OpenRig didn't take that answer."), ...(last ? { partlySent: true } : {}) });
    last = r.body;
    // A partial set changes the item's revision; the next question is answered against the revision Core holds now.
    if (calls.length > 1) { const again = await current(c, daemon, id, machine); if (!again.item) return json(res, 200, { ok: false, outcome: "unknown", why: "Part of the answer was sent; the rest couldn't be checked." }); rev = again.item.revision; fresh = again.item; }
  }
  const after = await current(c, daemon, id, machine);
  // Another machine's answered row leaves its open list, so after a recorded answer 'gone' there means closed.
  const afterItem = after.item ?? (machine && after.gone ? { ...it, open: false, state: "done", stateWords: "Done" } : null);
  if (convo && after.item) asConversationAsk(after.item, { asker: it.asker?.address }, c.who, after.row);
  const already = /already answered/i.test(JSON.stringify(last ?? ""));
  const outcome = already ? "already" : afterItem && afterItem.open && afterItem.ask.questions?.length && Object.keys(afterItem.ask.answers ?? {}).length < afterItem.ask.questions.length ? "partial" : "recorded";
  // A completed Decide becomes a decision record. The answer stands whatever happens here; a record that couldn't be
  // saved is said beside it (decisionWhy), never as a failed answer.
  // Words on a seat's permission prompt that went to the agent the person was talking to (Core's judging) aren't a decision yet: that agent
  // decides on them, so no record is saved for them.
  // Core says so on the answer (judging). A retry Core reconciled from its record, or an older reply without it, may not: words on a seat's
  // permission prompt in the person's conversation then read Core's own card for the prompt, whose answeredAs "words" says the same. A card
  // that can't be read saves no record either: retried words never become a decision.
  const looked = last?.answer?.judging !== true && convo && calls.some((x) => typeof x.decision === "string") && Array.isArray(now.row?.tags) && now.row.tags.includes("runner-permission")
    && outcome === "recorded" && afterItem?.open === false && !machine;
  const card = looked ? await openedAttention(c, daemon, id).catch(() => undefined) : null;
  const judging = last?.answer?.judging === true || (looked && judgedWords(card));
  const notNotified = judging && (last?.answer?.notNotified === true || card?.answered?.notNotified === true);
  // A context repair's answer is no Decision (recordFromAnswer says why), Accept or Not now; nor is Already done, or an ask of steps only:
  // nothing is saved for them, and nothing is said about saving.
  // A mixed card (a real question beside steps) saves its Decision when the person's Decide completes its real questions, with the settings
  // and the person of that Decide, whether or not steps are still open; a step's tick, closing the card or not, saves nothing (CodeRabbit's
  // thread at :1647 and A3 on #5538: a later tick by someone else saved a default one-time record under their name). The record holds the
  // real questions' answers only, never a step's Done.
  // The record holds what Core holds: the answers read before this one, then the choices actually sent, then the set Core holds after
  // it (its post-write read, the same set the completeness check below reads and the page gets back). So another person's answer that
  // completed or corrected a real question meanwhile is in the record, and a pick on a question Core had answered isn't sent, so it never
  // becomes the record's answer. Nothing the post-write read leaves out is lost (CodeRabbit on #5538).
  const sentChoices = Object.fromEntries(calls.filter((x) => typeof x.questionId === "string")
    .map((x) => [x.questionId, typeof x.decision === "string" ? { kind: "typed-reply", text: x.decision } : x.optionId]));
  const heldAfter = { ...(it.ask?.answers ?? {}), ...sentChoices,
    ...(afterItem?.ask?.answers && typeof afterItem.ask.answers === "object" ? afterItem.ask.answers : {}) };
  const realQs = (it.ask?.questions ?? []).filter((/** @type {any} */ q) => !isStepQuestion(q));
  const mixed = realQs.length > 0 && realQs.length < (it.ask?.questions?.length ?? 0);
  const decidedNow = mixed ? !stepTick && afterItem && realQs.every((/** @type {any} */ q) => (afterItem.ask?.answers ?? {})[q.id] != null || afterItem.open === false)
    && (calls.some((x) => realQs.some((/** @type {any} */ q) => q.id === x.questionId)) || calls.some((x) => typeof x.decision === "string"))
    : afterItem?.open === false;
  const saved = (outcome === "recorded" || (mixed && outcome === "partial")) && decidedNow && !machine && !judging && !alreadyDone && !stepsOnly(it) && !it?.contextRepair && !it?.heldReply   // a held reply's approval is the send, not a decision
    ? await decide(c, daemon, { ...it, ask: { ...it.ask, ...(mixed ? { questions: realQs } : {}), answers: heldAfter } }, { ...body, choices: {} }, actor) : null;
  // Where Core put the answer that closed the ask: back to the asker as a new row (delivered), or kept on the ask itself because this
  // OpenRig doesn't know the asker's rig. A receipt says "told" only when delivered (A2). Kept is Core's own word for it ("Your answer is
  // kept on …"), never its own id alone: a runner's permission request and a host pairing ask are answered in the ask too, read there by
  // their runner or poll, and those keep their sent-to line (createHumanAnswer; CodeRabbit A2 on #5538).
  const keptSaid = typeof last?.answer?.message === "string" && /\bis kept on\b/.test(last.answer.message)
    && !(Array.isArray(now.row?.tags) && now.row.tags.includes("runner-permission"));
  const closedBy = afterItem?.open === false && typeof last?.createdQitemId === "string"
    ? (last.createdQitemId !== id ? "delivered" : keptSaid ? "kept" : null) : null;
  // On another machine: what happened next there (the agent has the answer; the work it was holding up), for the card to show and link.
  const next = machine && askerAddr && (outcome === "recorded" || outcome === "already") ? await continuation(daemon, machine, askerAddr, id, heldIds) : null;
  // And Studio's own note of it, so Decided finds this answer again after a reload (home's Decided reads home's Core only). The answer
  // stands whatever happens here.
  if (machine && outcome === "recorded" && afterItem?.open === false) await keepRemoteDecided(c, { machine, id, title: it.title ?? null,
    from: askerAddr, words: forWords ?? sentWords ?? (setWords || null), held: heldIds, by: sentAs ?? actor }).catch(() => null);
  // Where the answer actually went, and Your replies' note of it, by the same rule a retry that finds it landed uses (landedReceipt).
  const receipt = await landedReceipt(c, { id, it, row: after.row, convo, machine, judging, notNotified, reply: outcome === "recorded" ? replyWords : null, operationId, daemon });
  return json(res, 200, { ok: true, outcome, item: afterItem, ...receipt, ...(closedBy ? { [closedBy]: true } : {}),
    ...(saved?.ok ? { decision: { id: saved.id, title: saved.decision.title } } : saved ? { decisionWhy: saved.why } : {}),
    ...(next ? { next: { ...next, machineName: machinesPlace.names(daemon).get(machine) ?? null } } : {}) });
}
/** Who a Decisions record says decided: the verified actor by id and name; anyone with no person of their own here, by the email they
 *  signed in with. Behind a door, someone with no person here decides as themselves only: the write goes as the card's person (writerFor),
 *  but the record never takes that person's id or name, so Decisions never names them or marks it "you" for them.
 *  @param {any} c @param {unknown} actor @returns {{ actorId: string | null, name: string }} */
export function decidedBy(c, actor) {
  if (c.door && !c.verified) return { actorId: null, name: c.actedBy ?? DOOR_SOMEONE };
  const actorId = typeof actor === "string" && actor.endsWith("@external") ? actor.slice(0, -9) : (c.door ? null : c.person?.entityId) ?? actor;
  const name = c.actedBy && !c.verified ? c.actedBy : c.who?.people?.find((/** @type {any} */ h) => h.id === actorId)?.name || (actorId === c.person?.entityId ? c.person.name : null) || actorId;
  return { actorId: /** @type {any} */ (actorId), name: String(name) };
}
async function decide(c, daemon, it, body, actor) {
  const { recordFromAnswer } = await import("./lib/decision-from-answer.mjs");
  // Who decided: the verified actor by name; anyone with no person of their own here, by the email they signed in with.
  const { actorId, name } = decidedBy(c, actor);
  return recordFromAnswer(daemon, { it, choices: body.choices, text: body.text, textFor: body.textFor, edit: body.decision, person: { entityId: actorId }, name, actor })
    .catch(() => ({ ok: false, why: "This decision couldn't be saved to Decisions." }));
}
/** Home's Core relays a write on another machine and, when that fails, answers 502 remote_action_failed {failureClass,
 *  remoteStatus, detail} (Core main routes/mission-control.ts). Only an unreachable machine or a timeout ('unreachable', or a 5xx there)
 *  leaves the write unknown. A refusal there (a 4xx), a key that machine didn't accept, or a machine home doesn't list sent nothing that
 *  was recorded, so it's a definite refusal, read as that status: a retry isn't stuck on "isn't confirmed", and Check doesn't loop. */
export function relayed(r, machine, name = null) {
  const b = r?.body;
  if (!machine || r?.status !== 502 || b?.error !== "remote_action_failed") return r;
  const s = b.remoteStatus, said = typeof b.detail === "string" && b.detail.trim() ? b.detail.trim().slice(0, 300) : null;
  if (b.failureClass === "remote-error" && Number.isInteger(s) && s >= 400 && s < 500) {
    // Core forwards the other machine's error code, not its sentence. A code is never shown: it's kept as the error (each caller reads
    // its meaning), with words only where they say what to do; otherwise the caller's own words for that refusal.
    if (said && /^[a-z0-9_]+$/.test(said)) return { status: s, body: { error: said, ...(said === "answer_not_recorded" ? { message: MACHINES_WORDS.notRecorded(name) } : {}) } };
    return { status: s, body: { message: said ?? MACHINES_WORDS.tookIt(name) } };
  }
  if (b.failureClass === "auth-failed") return { status: 403, body: { message: MACHINES_WORDS.key(name) } };
  if (["unknown-host", "registry", "unsupported-transport"].includes(b.failureClass)) return { status: 400, body: { message: MACHINES_WORDS.gone(name) } };
  return r;
}
const whoName = (w) => w?.name || (typeof w?.address === "string" && w.address ? w.address.split("@")[0] : "the agent");
// Words for a refusal, never a bare code (Core's error codes, and a code forwarded from another machine, aren't words for a person).
const CODE = /^[a-z0-9_]+$/;
const why = (b) => (typeof b?.message === "string" && !CODE.test(b.message) ? b.message : typeof b?.error === "string" && !CODE.test(b.error) ? b.error : typeof b?.why === "string" ? b.why : null);

/** Every open card takes a reply, as a NOTE on its row from the person (Core's annotate verb, as Withdraw uses).
 *  A reply is never an answer (answering stays on the displayed revision's own-words box and Decide, through answer());
 *  real Core refuses notes on a closed row (requireMutableQitem), so only an open row takes one; Core's annotate is append-only,
 *  so an operation id is reserved here before it's posted and is posted at most once: a confirmed one answers from this record, and an unconfirmed
 *  one stays 'Not confirmed' (the person checks the card), never re-posted. */
async function reply(c, body, { daemon, json, res }) {
  const { id, text, operationId, revision = null } = body;
  if (!(typeof id === "string" && ID.test(id))) return json(res, 400, { ok: false, why: "Which item?" });
  if (!(typeof text === "string" && text.trim() && text.length <= 4000)) return json(res, 400, { ok: false, why: "Write your reply first." });
  if (!(typeof operationId === "string" && OP.test(operationId))) return json(res, 400, { ok: false, why: "A reply needs its operation id." });
  if (!(revision === null || typeof revision === "string")) return json(res, 400, { ok: false, why: "Which version of the item?" });
  if (typeof daemon.post !== "function") return json(res, 503, { ok: false, outcome: "refused", why: "Replying isn't set up on this machine." });
  const mm = machineIn(body); if (!mm.ok) return json(res, 400, { ok: false, why: "Which machine?" });
  const machine = mm.machine;
  if (!c.store.writable) return json(res, 503, { ok: false, why: c.readOnlyWhy });
  const unconfirmed = { ok: false, outcome: "unknown", why: "Your reply isn't confirmed. Check this card before sending again." };
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify([id, text.trim()])).digest("hex");
  // An operation this person already sent answers from its receipt FIRST, before any check for a new append, so a
  // replay after a lost answer still says 'Sent' even if the card has since changed or closed. Receipts are keyed by the viewed person, or
  // with nobody viewed, by who sent it (their person, or the address they used).
  {
    const known = c.store.read?.("sent");
    const prior0 = known?.ok ? known.data?.byPerson?.[pidOf(c)]?.[operationId] : null;
    if (prior0) {
      if (prior0.fingerprint && prior0.fingerprint !== fingerprint) return json(res, 409, { ok: false, outcome: "refused", why: "This operation belongs to a different reply. Nothing was sent." });
      if (prior0.at && prior0.fingerprint === fingerprint) return json(res, 200, { ok: true, outcome: "sent", kind: prior0.kind ?? "note", at: prior0.at, op: operationId });
      return json(res, 200, unconfirmed);
    }
  }
  const now = await current(c, daemon, id, machine);
  if (now.gone) return json(res, 404, { ok: false, outcome: "gone", why: "This item isn't there any more." });
  // Read before anything is sent: nothing went, so it's a definite "not sent", never "not confirmed".
  if (now.unknown) return json(res, 503, { ok: false, outcome: "unread", why: "This item couldn't be read, so nothing was sent. Try again in a moment." });
  // Any open card on this Studio takes a reply, from anyone admitted: as themselves, or as the card's person with who they are recorded.
  const whose = personAt(c, PERSON_ADDR.test(now.row?.destinationSession ?? "") ? now.row.destinationSession : now.row?.blockedOn);
  const it = now.item, actor = writerFor(c, whose ? forOf({}, whose) : null), pid = pidOf(c);
  if (!it.open) return json(res, 409, { ok: false, outcome: "refused", why: `This is ${it.stateWords?.toLowerCase() ?? "closed"} now, so a note can't be added to it.` });
  // Bound to the version the person saw. A changed item refuses (the draft stays) rather than land on what they didn't read.
  // An open update joins the list from rows that carry no revision, so its card has nothing to compare, and a plain note on it is harmless.
  // Anything else (a park that now waits on this person, another machine's row, a non-update) keeps the check.
  const resumes = !machine && now.row?.state === "blocked" && typeof now.row.blockedOn === "string"
    && (PERSON_ADDR.test(now.row.blockedOn) || [actor, personAddress(c.person)].includes(now.row.blockedOn)) && now.row.destinationSession !== now.row.blockedOn;
  const plainUpdateNote = revision === null && !machine && !resumes && it.ask?.intent === "update";
  if (!plainUpdateNote && !sawCurrent(revision, it, now, machine)) return json(res, 409, { ok: false, outcome: "changed", why: "This changed since you opened it, so your reply wasn't sent. Read it again, then send." });
  const rec = { id, kind: "note", fingerprint, title: it.title ?? null, preview: text.trim().slice(0, 140), ...(machine ? { machine } : {}) };
  // Reserve the operation id first (one store write), so two sends of it never both reach Core.
  const reserved = await c.store.update("sent", (d) => {
    const byPerson = { ...(d.byPerson ?? {}) }, mine = { ...(byPerson[pid] ?? {}) };
    if (mine[operationId]) return { data: d, result: { prior: mine[operationId] } };
    mine[operationId] = { ...rec, pending: true, started: new Date().toISOString() };
    // Receipts are replay protection, not a view cache: evicting either a pending or confirmed operation permits another Core post.
    byPerson[pid] = mine;
    return { data: { ...d, byPerson }, result: { reserved: true } };
  }).catch(() => ({ ok: false }));
  if (!reserved.ok) return json(res, 503, { ok: false, outcome: "refused", why: "Studio couldn't record this reply, so it wasn't sent." });
  const prior = reserved.result?.prior;
  if (prior?.fingerprint && prior.fingerprint !== fingerprint) return json(res, 409, { ok: false, outcome: "refused", why: "This operation belongs to a different reply. Nothing was sent." });
  if (prior?.at && prior.fingerprint === fingerprint) return json(res, 200, { ok: true, outcome: "sent", kind: prior.kind ?? "note", at: prior.at, op: operationId });
  if (prior) return json(res, 200, unconfirmed);
  const settle = (fn) => c.store.update("sent", (d) => {
    const byPerson = { ...(d.byPerson ?? {}) }, mine = { ...(byPerson[pid] ?? {}) };
    fn(mine); byPerson[pid] = mine;
    return { data: { ...d, byPerson }, result: mine[operationId] ?? null };
  }).catch(() => null);
  // An agent's own work parked on this person (blocked on them, on this machine): the reply IS what it's waiting for, so it goes as Core's
  // resolve, which un-parks the row to in-progress with the person's words as its note and nudges the agent with them. Annotate tells
  // nobody, so the agent never heard a reply here. Another machine's park keeps the note until resolve's forwarding
  // there is proved.
  const r = resumes
    ? relayed(await daemon.post("/api/mission-control/action", { verb: "resolve", qitemId: id, actorSession: actor, decision: text.trim(), auditNotes: { operationId, ...(c.actedBy ? { actedBy: c.actedBy } : {}) } }))
    : relayed(await daemon.post("/api/mission-control/action", { verb: "annotate", qitemId: id, actorSession: actor, annotation: text.trim(), auditNotes: { operationId, ...(c.actedBy ? { actedBy: c.actedBy } : {}) }, ...(machine ? { hostId: machine } : {}) }), machine, machine ? machinesPlace.names(daemon).get(machine) ?? null : null);
  if (r.status === 0 || r.status >= 500 || r.status === undefined) return json(res, 200, unconfirmed);   // stays reserved: never re-posted
  if (!(r.status >= 200 && r.status < 300)) {
    await settle((mine) => { delete mine[operationId]; });   // a definite refusal wrote nothing, so the same words can be sent again
    // The park ended between the read above and resolve (someone answered, the agent moved on): Core's refusal is its own sentence, never
    // words for a person, so it reads as the card having changed, and the draft stays.
    if (resumes && ["qitem_not_leg1_parked", "decision_required"].includes(r.body?.error ?? r.body?.code)) return json(res, 409, { ok: false, outcome: "changed", why: "This changed since you opened it, so your reply wasn't sent. Read it again, then send." });
    return json(res, r.status === 409 ? 409 : r.status === 403 ? 403 : 400, { ok: false, outcome: "refused", why: why(r.body) ?? "OpenRig didn't take the note, so it wasn't sent." });
  }
  const at = new Date().toISOString(), kind = resumes ? "resumed" : "note";
  await settle((mine) => { mine[operationId] = { ...rec, kind, at }; });
  return json(res, 200, { ok: true, outcome: "sent", kind, at, op: operationId });
}
/** 'Your replies': what this person sent from Studio (the newest 50 from the last 14 days), each with its state from Core:
 *  sent (Core took it, which is why it's recorded); 'picked-up' once someone other than the person and the daemon moved that row after the send
 *  (only when that's recorded, never assumed); 'answered' when that move closed the row with a resolution, which is shown. */
async function sentList(c, daemon, json, res) {
  if (!c.person) return json(res, 200, { known: false, why: "Your replies are listed for the person you're viewing as. Choose who you are in the account menu to see them.", items: [] });
  const d = c.store.read?.("sent");
  const mine = d?.ok ? d.data?.byPerson?.[c.person.entityId] ?? {} : null;
  if (!mine) return json(res, 200, { known: false, why: "What you sent couldn't be read right now.", items: [] });
  const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
  const recs = Object.entries(mine).map(([op, x]) => ({ op, ...x })).filter((x) => x.at && String(x.at) >= since)   // confirmed sends only
    .sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 50);
  const actor = personAddress(c.person);
  const items = [];
  // A reply on another machine names it as Needs you does (its 'name <label>' note), read only when there is one.
  const names = recs.some((x) => x.machine) ? machinesPlace.names(daemon) : new Map();
  for (let i = 0; i < recs.length; i += 8) {
    items.push(...await Promise.all(recs.slice(i, i + 8).map(async (x) => {
      // A reply on another machine's row; home's queue has no history for it (or another row with its id), so it reads 'sent'.
      if (x.machine) return { ...x, machineName: names.get(x.machine) ?? UNNAMED_MACHINE, status: "sent", by: null };
      const [tr, one] = await Promise.all([daemon(`/api/queue/${encodeURIComponent(x.id)}/transitions`).catch(() => null), daemon(`/api/queue/${encodeURIComponent(x.id)}`).catch(() => null)]);
      const list = tr?.status === 200 ? (Array.isArray(tr.body) ? tr.body : Array.isArray(tr.body?.transitions) ? tr.body.transitions : null) : null;
      if (!list) return { ...x, status: "sent", by: null, unknown: true };
      const after = list.find((t) => String(t.ts ?? t.at ?? "") > x.at && typeof t.actorSession === "string" && t.actorSession !== actor && !t.actorSession.startsWith("daemon@"));
      if (!after) return { ...x, status: "sent", by: null };
      const row = one?.status === 200 && one.body?.qitemId === x.id ? one.body : null;
      // The latest close by that same seat after the send (the first move found can be its pick-up, never the close).
      const closedBy = [...list].reverse().find((t) => String(t.ts ?? t.at ?? "") > x.at && t.actorSession === after.actorSession && ["done", "handed-off", "denied", "canceled"].includes(t.state));
      const answered = closedBy && ["done", "handed-off", "denied", "canceled"].includes(closedBy.state) && typeof row?.resolution === "string" && row.resolution.trim();
      return { ...x, status: answered ? "answered" : "picked-up", by: { who: classify(after.actorSession, c.who), at: (answered ? closedBy : after).ts ?? null },
        ...(answered ? { answer: row.resolution.trim().slice(0, 600) } : {}) };
    })));
  }
  return json(res, 200, { known: true, viewKey: c.person.entityId, items });
}

async function ackUpdate(c, id, layer, { json, res }) {
  const vp = viewOf(c);
  if (!vp) return json(res, 409, { ok: false, outcome: "changed", why: NO_VIEW });
  const key = UPDATE + id, rec = { layer: layer === "later" ? "acknowledged" : "hidden", at: new Date().toISOString() };
  const r = await c.store.update("attention", (d) => {
    const byPerson = { ...(d.byPerson ?? {}) }, mine = { ...(byPerson[vp.entityId] ?? {}) };
    // Older than any update FYI still shows: dropped, so the record stays small.
    const old = Date.now() - 4 * UPDATE_DAYS * 86_400_000;
    for (const k of Object.keys(mine)) if (k.startsWith(UPDATE) && !(Date.parse(mine[k]?.at ?? "") >= old)) delete mine[k];
    mine[key] = mine[key] ?? rec;   // a repeat keeps the first choice
    byPerson[vp.entityId] = mine;
    return { data: { ...d, byPerson }, result: mine[key] };
  });
  return json(res, r.ok ? 200 : 503, r.ok ? { ok: true, id, record: r.result } : { ok: false, why: r.why });
}

/** A person's signal about a card of their own, for their Needs you notes: Core's mission-control feedback verb (more, fewer, later,
 *  declined, already-done, with their words). Only the person's own act, in their own view, on a card on this machine (the notes and their
 *  signals are this machine's): anyone else acting there, or another machine's card, teaches nothing. Best effort: a signal that doesn't
 *  reach Core never undoes the act it came with. @returns {Promise<boolean>} */
async function recordSignal(c, daemon, { id, to, machine = null, signal, words = null, tags = null }) {
  const vp = viewOf(c), own = vp ? personAddress(vp) : null;
  // A context repair (Core's context-repair:<id> tag) comes from the context check, which doesn't read the notes: no signal to teach them.
  if (isContextRepairRow({ tags })) return false;
  // Only the person, on a card addressed to them: someone acting on another person's card teaches nobody's notes.
  if (!own || machine || c.actedBy || c.actor !== own || to !== own || typeof daemon.post !== "function") return false;
  const said = typeof words === "string" && words.trim() ? words.trim().slice(0, 600) : null;
  try {
    const r = await daemon.post("/api/mission-control/action", { verb: "feedback", qitemId: id, actorSession: own, signal, ...(said ? { annotation: said } : {}) });
    return !!r && r.status >= 200 && r.status < 300;
  } catch { return false; }
}

/** A row Core's context check opened to offer a repair: its context-repair:<id> tag. */
const isContextRepairRow = (/** @type {any} */ row) => Array.isArray(row?.tags) && row.tags.some((t) => typeof t === "string" && /^context-repair:[0-9a-f]{16}$/.test(t));

/** The More like this / Fewer like this pair on a card of the person's own, open or closed. */
async function giveFeedback(c, body, { daemon, json, res }) {
  const { id, signal, words } = body;
  if (!(typeof id === "string" && ID.test(id))) return json(res, 400, { ok: false, why: "Which item?" });
  if (signal !== "more" && signal !== "fewer") return json(res, 400, { ok: false, why: "More like this, or fewer?" });
  if (words !== undefined && words !== null && !(typeof words === "string" && words.length <= 600)) return json(res, 400, { ok: false, why: "Say it in a few words (600 characters at most)." });
  const vp = viewOf(c), own = vp ? personAddress(vp) : null;
  if (!own) return json(res, 409, { ok: false, outcome: "changed", why: FEEDBACK_WORDS.noView });
  if (c.actedBy || c.actor !== own) return json(res, 403, { ok: false, why: FEEDBACK_WORDS.notYours(vp.name || vp.entityId) });
  const mm = machineIn(body); if (!mm.ok || mm.machine) return json(res, 400, { ok: false, why: FEEDBACK_WORDS.otherMachine });
  const now = await current(c, daemon, id, null);
  if (!now.row) return json(res, now.gone ? 404 : 503, { ok: false, why: now.gone ? "This item isn't there any more." : "This item couldn't be read, so nothing was recorded." });
  if (now.row.destinationSession !== own) return json(res, 409, { ok: false, outcome: "changed", why: FEEDBACK_WORDS.notTheirCard });
  if (isContextRepairRow(now.row)) return json(res, 409, { ok: false, outcome: "refused", why: FEEDBACK_WORDS.contextRepair });
  if (!(await recordSignal(c, daemon, { id, to: now.row.destinationSession, signal, words, tags: now.row.tags }))) return json(res, 502, { ok: false, why: FEEDBACK_WORDS.notRecorded });
  return json(res, 200, { ok: true, id, signal });
}

/** The pair's refusals (the pair's own words are the page's, TEACH_WORDS). */
export const FEEDBACK_WORDS = {
  noView: "Choose who you are in the account menu, so this goes into your own notes.",
  notYours: (/** @type {string} */ name) => `Only ${name} can say what to bring them.`,
  otherMachine: "This card is on another machine, so its notes are kept there.",
  notTheirCard: "This card isn't addressed to you, so it doesn't teach your notes.",
  notRecorded: "That wasn't recorded. Try again in a moment.",
  contextRepair: "OpenRig's context check asks this one, not your notes, so this wouldn't change what it brings you.",
};

/** How many layer changes made for someone else are kept (Later, Bring back, Withdraw with actedBy). */
const LAYER_LOG_MAX = 200;
async function setLayer(c, body, { daemon, json, res }) {
  const { id, layer, reason } = body;
  if (!(typeof id === "string" && ID.test(id))) return json(res, 400, { ok: false, why: "Which item?" });
  if (!["current", "later", "withdrawn"].includes(layer)) return json(res, 400, { ok: false, why: "Later, Bring back or Withdraw?" });
  // An Undo names its save as the time it was made; anything else there is a malformed request, never an Undo without the check.
  if (body.ifSavedAt !== undefined && typeof body.ifSavedAt !== "string") return json(res, 400, { ok: false, why: "Which save does this Undo name?" });
  if (!c.store.writable) return json(res, 503, { ok: false, why: c.readOnlyWhy });
  if (!c.layersKnown) return json(res, 503, { ok: false, why: "Later and Withdrawn aren't available right now." });
  const mm = machineIn(body); if (!mm.ok) return json(res, 400, { ok: false, why: "Which machine?" });
  // Withdrawing again with the same reason changes nothing and sends nothing twice. Checked before Core is read: the
  // first one closed the ask (an answer), so it may no longer be there.
  { const k0 = itemKey(id, mm.machine), h0 = c.mine?.[k0];
    if (layer === "withdrawn" && h0?.layer === "withdrawn" && typeof reason === "string" && h0.reason === reason.trim()) return json(res, 200, { ok: true, id, record: h0 }); }
  const now = await current(c, daemon, id, mm.machine);
  if (!now.item) return json(res, now.gone ? 404 : 503, { ok: false, why: now.gone ? "This item isn't there any more." : "This item couldn't be read, so nothing was changed." });
  // A human update shown in FYI: Acknowledge (later) or Hide (withdrawn) is the viewer's own view of it, recorded here only, with no Core
  // note (an update takes no answer). A closed one always; an open one when it's Acknowledge or Hide (no reason). Decline sends a reason,
  // and goes on to tell the asker through Core as for any other card.
  if (layer !== "current" && now.row?.humanIntent === "update" && (now.row.state === "done" || typeof reason !== "string")) return ackUpdate(c, id, layer, { json, res });
  // Later / Withdraw act on any item waiting on anyone here (the team's list); Bring back on one in this view's Later or Withdrawn.
  const key = itemKey(id, mm.machine);   // (machine, id): the same qitem id on another machine is another item
  const had = c.mine?.[key] ?? null;
  /** @type {any} */ let mine = null;
  if (layer === "current") {
    if (!had) return json(res, 409, { ok: false, outcome: "changed", why: "That item isn't in your Later or Withdrawn list." });
    // An Undo names the save it undoes (when that save was made): saved again since, or declined, it's another record, and this Undo leaves it.
    // Bring back from Saved for later or Declined names none.
    if (typeof body.ifSavedAt === "string" && (had.layer !== "later" || had.at !== body.ifSavedAt))
      return json(res, 409, { ok: false, outcome: "changed", why: "It was saved again or moved since, so this Undo did nothing." });
  }
  else {
    const w = await oneAsk(c, daemon, id, mm.machine, now);
    mine = w.item;
    if (!mine) return w.known ? json(res, 409, { ok: false, outcome: "changed", why: "This isn't waiting on anyone now, so nothing was changed." })
      : json(res, 503, { ok: false, outcome: "unread", why: "What's waiting couldn't be read, so nothing was changed. Try again in a moment." });
    // A seat's permission prompt sent to the person's conversation is answered there or in its terminal, never by a
    // Decline here (its "Declined by …" would be an answer to the prompt). From this fresh read, as answer() refuses it, never the card.
    if (layer === "withdrawn" && mine.askedIn === "conversation" && mine.inTerminal) return json(res, 409, { ok: false, outcome: "refused", why: `Answer this in ${whoName(mine.asker)}'s terminal, or in your conversation with it.` });
  }
  // Whose view the record goes in: the viewed person's, else the actor's own; never the card's person's (a Later there would hide the card
  // from them). Nobody to keep it for: Later says so; a Decline still goes to Core, and nobody's Declined list keeps it.
  const vp = viewOf(c);
  if (!vp && layer === "later") return json(res, 409, { ok: false, outcome: "changed", why: NO_VIEW });
  const writer = writerFor(c, mine);
  let tell = null;   // after a Withdraw: whether the asker was told (Core's answer reply), for the page's only fallback line
  if (layer === "withdrawn") {
    if (!(typeof reason === "string" && reason.trim() && reason.length <= 300)) return json(res, 400, { ok: false, why: "Say in a few words why you're withdrawing it." });
    if (typeof daemon.post !== "function") return json(res, 503, { ok: false, why: "Withdrawing isn't set up on this machine." });
    // Withdraw tells the asker: mission control's own 'answer', the person's
    // words as the decision. Core sends the asking seat one reply row (it wakes) and closes the ask once; with hostId the same verb runs on
    // the asker's machine. Core's annotate is audit-only and tells nobody, so it's used only for an item that can't take an answer here (no
    // revision), and then the page says the asker wasn't told. Recorded here only after Core took it. A stable operation id per person,
    // item and reason, so a retry (or a lost store write, then a retry) is answered from Core's record.
    const op = "wd-" + crypto.createHash("sha256").update(`${vp?.entityId ?? pidOf(c)}\n${key}\n${reason.trim()}`).digest("hex").slice(0, 32);
    // Who declined is who acted (their name, or the email they signed in with), "for <the card's person>" when that's someone else.
    const ip = mine?.for ?? null, local = c.actedBy === UNATTRIBUTED;
    const who = !c.verified && c.actedBy && !local ? c.actedBy : (personAt(c, writer)?.name ?? personAt(c, writer)?.entityId ?? c.person?.name ?? c.person?.entityId ?? ip?.name ?? "someone here");
    const forName = ip && !local && (c.actedBy ? true : ip.address !== writer) ? ip.name : null;
    const it = now.item, words = WITHDRAW_WORDS.decision(who, reason.trim(), forName);
    const answerable = it.open && !!it.revision && it.ask?.intent !== "update";
    const r = relayed(await daemon.post("/api/mission-control/action", answerable
      ? { verb: "answer", qitemId: id, actorSession: writer, ...(studioRevision(it.revision) ? {} : { expectedRevision: it.revision }), decision: words, ...((it.ask?.questions?.length ?? 0) > 1 ? { closeAsk: true } : {}), auditNotes: { operationId: op, ...(c.actedBy ? { actedBy: c.actedBy } : {}) }, ...(mm.machine ? { hostId: mm.machine } : {}) }
      : { verb: "annotate", qitemId: id, actorSession: writer, annotation: `Withdrawn by the person here: ${reason.trim()}`, auditNotes: { operationId: op, ...(c.actedBy ? { actedBy: c.actedBy } : {}) }, ...(mm.machine ? { hostId: mm.machine } : {}) }).catch(() => ({ status: 0, body: null })), mm.machine, mm.machine ? machinesPlace.names(daemon).get(mm.machine) ?? null : null);
    if (r.status === 0 || r.status === undefined || r.status >= 500) return json(res, 502, { ok: false, outcome: "unknown", why: why(r.body) ?? "Your withdrawal isn't confirmed. Check the item before withdrawing again." });
    if (r.status === 409) return json(res, 409, { ok: false, outcome: "changed", why: why(r.body) ?? "This changed since you opened it, so it wasn't withdrawn. Read it again first." });
    if (!(r.status >= 200 && r.status < 300)) return json(res, r.status >= 400 && r.status < 500 ? r.status : 502, { ok: false, why: why(r.body) ?? "OpenRig didn't take it, so it wasn't withdrawn." });
    const asker = it.asker ?? it.from ?? null, name = asker?.name ?? (typeof asker?.address === "string" ? asker.address.split("@")[0] : "Who asked");
    tell = answerable ? { told: true, name } : { told: false, name, why: WITHDRAW_WORDS.sendFailed(name) };
  }
  const at = new Date().toISOString();
  if (!vp) return json(res, 200, { ok: true, id, record: { layer, at }, ...(tell ? { tell } : {}) });   // declined in Core; nobody's view to list it in
  // Who moved a card in someone else's view: the visitor's email (actedBy), or a verified person who isn't the view's.
  const by = c.actedBy ?? (typeof c.actor === "string" && c.actor && c.actor !== personAddress(vp) ? c.actor : null);
  const UNDONE_ELSEWHERE = {};
  const r = await c.store.update("attention", (d) => {
    const byPerson = { ...(d.byPerson ?? {}) }, mine = { ...(byPerson[vp.entityId] ?? {}) };
    // The Undo's save is checked again here, in the store's own turn: one saved again while Core was read is another record, and stays.
    if (layer === "current" && typeof body.ifSavedAt === "string" && (mine[key]?.layer !== "later" || mine[key]?.at !== body.ifSavedAt)) return { result: UNDONE_ELSEWHERE };
    // A Withdraw closes the ask in Core (an answer), so its record keeps what Withdrawn shows once the ask has left Core's open list: the
    // title, who asked and the machine (another machine's closed rows aren't readable from home).
    const it0 = now.item, asker0 = it0?.asker ?? it0?.from ?? null;
    if (layer === "current") delete mine[key]; else mine[key] = { layer, at, ...(by ? { by } : {}), ...(layer === "withdrawn" ? { reason: reason.trim(), title: String(it0?.title ?? "").slice(0, 200),
      ...(asker0 && typeof asker0.address === "string" ? { from: asker0.address.slice(0, 241) } : {}), ...(mm.machine ? { machine: mm.machine } : {}) } : {}) };
    byPerson[vp.entityId] = mine;
    // Someone acting in another person's view: who set it aside or brought it back is kept, as an answer's actedBy is. A Bring back
    // removes the item's record, so the account of it lives here, newest LAYER_LOG_MAX.
    const layerLog = by ? [...(Array.isArray(d.layerLog) ? d.layerLog : []), { person: vp.entityId, key, layer, by, at }].slice(-LAYER_LOG_MAX) : d.layerLog;
    return { data: { ...d, byPerson, ...(layerLog ? { layerLog } : {}) }, result: mine[key] ?? { layer: "current", at } };
  });
  if (!r.ok) return json(res, 503, { ok: false, why: r.why });
  if (r.result === UNDONE_ELSEWHERE) return json(res, 409, { ok: false, outcome: "changed", why: "It was saved again or moved since, so this Undo did nothing." });
  // Later and a Decline teach the person's notes (Bring back takes nothing back: it's no signal).
  if (layer !== "current") await recordSignal(c, daemon, { id, to: now.row?.destinationSession, machine: mm.machine, signal: layer === "later" ? "later" : "declined", words: layer === "withdrawn" ? reason : null, tags: now.row?.tags });
  return json(res, 200, { ok: true, id, record: r.result, ...(tell ? { tell } : {}) });
}

/** Withdraw's words. The decision Core records (and the asker reads); the line for when nobody was told. */
export const WITHDRAW_WORDS = {
  decision: (/** @type {string} */ person, /** @type {string} */ reason, /** @type {string | null | undefined} */ forName = null) => `Declined by ${person}${forName ? ` for ${forName}` : ""}: ${reason}`,
  sendFailed: (/** @type {string} */ asker) => `${asker} wasn't told: the message didn't go through. Tell it yourself in Talk.`,
};

export default handle;
