// @ts-check
// A seat on another of the person's machines, acting in place: its Work (its queue there, what it has waiting on the person, each opening in
// Needs you, and Ask) and its Conversation's reads and send (pairedConversationApi, drawn by index.mjs conversation(), the same page as a
// local agent's). Its Terminal is a tab only where home's Core relays it (machine-term.mjs). machines.mjs calls these from the agent's page.
import { html, render, nothing, mount } from "../../shell/tpl.mjs";
import { api } from "../../shell/api.mjs";
import { FWORDS } from "../work/fleet.mjs";
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's): two senders with one short name read apart
// The most one send through machinetalk carries: Core's 4000 less the line machinetalk adds to every send (machinetalk's ANSWER_HERE, 86
// characters, plus a blank line), so no send takes words the server then refuses as too long. machine-talk.test pins the two together.
export const TALK_MAX = 3909;
// Ask's box: the same rule for the line machineask adds to every Ask: the answer goes on the row. machine-ask.test pins the two.
export const ASK_MAX = 3608;

// The section is Needs you, as in Studio; the outcomes match the composer's.
export const SWORDS = Object.freeze({
  heading: "Needs you",
  none: (agent) => `Nothing from ${agent} needs you.`,
  cant: (agent) => `Couldn't read what ${agent} needs from you. Try again in a moment.`,
  open: "Open in Needs you →",
  // "Ask <agent>": a queue row there with a nudge (server/places/machineask.mjs); the agent answers in its own time, in its work.
  askHint: (agent, machine) => `Goes to ${agent}'s queue on ${machine}. Answers show in Work.`,
  // Work's pointer to asking: the Conversation's chat box, "Send as a queue request".
  askInConversation: (agent) => `Send ${agent} a queue request from`,
  toConversation: "Conversation →",
  sending: "Sending…",
  sent: (agent, machine) => `Delivered to ${machine}. ${agent} hasn't started on it yet.`,
  failed: "Not sent. Your question is still here, so try again.",
  unknown: (agent) => `We couldn't confirm it was sent. Check ${agent}'s work before asking again.`,
});

/** Needs-you items on `machine` sent or asked by `seat` (the server's item: machine = its hostId, from/asker = who it came from). */
export function seatItems(items, machine, seat) {
  return (Array.isArray(items) ? items : []).filter((i) => i && i.machine === machine
    && ((i.from && i.from.address === seat) || (i.asker && i.asker.address === seat)));
}
/** The server's item key (needs/index.mjs keyOf): another machine's item is '<machine>/<id>'. */
const keyOf = (/** @type {any} */ i) => (i?.machine ? `${i.machine}/${i.id}` : i?.id);

/**
 * What the browser can say about one Ask: "sent" only when the host says outcome "sent". A dropped connection (status 0), or a
 * 200 the browser couldn't read (api() gives { ok: true }), may still have reached Core, so it's "unknown", never "Delivered" or "Not sent".
 * @param {any} r api()'s answer @returns {"sent" | "unknown" | "refused" | "failed"}
 */
export function askOutcome(r) {
  if (r?.outcome === "sent") return "sent";
  if (!r || r.outcome === "unknown" || r.status === 0 || (r.ok !== false && r.outcome === undefined)) return "unknown";
  return r.outcome === "refused" && r.why ? "refused" : "failed";
}

/** What the seat needs from you, and where to ask it for something (the Conversation's chat box, "Send as a queue request").
 *  @param {Element | null} el @param {{ machine: string, seat: string, agent: string }} who @param {any} ctx @param {AbortSignal} signal */
export async function drawSeatItems(el, { machine, seat, agent }, ctx, signal) {
  if (!el) return;
  const r = await ctx.api("/api/places/needs/items", { signal }).catch(() => null);
  if (signal.aborted) return;
  const ok = r && r.ok !== false && Array.isArray(r.items);
  const mine = ok ? seatItems(r.items, machine, seat) : [];
  render(html`<div class="card" data-seat-items style="margin-top:12px;padding:12px 16px"><h3 class="lab" style="margin:0 0 8px">${SWORDS.heading}</h3>${
    !ok ? html`<p class="muted" role="status">${typeof r?.why === "string" && r.why ? r.why : SWORDS.cant(agent)}</p>`
    : !mine.length ? html`<p class="muted">${SWORDS.none(agent)}</p>`
    : html`<ul style="list-style:none;margin:0;padding:0">${mine.map((i) => html`<li style="padding:4px 0"><a class="lnk" data-seat-item href=${ctx.href({ needs: { open: keyOf(i) } })}>${i.title || i.ask?.question || SWORDS.open}</a>${
      i.stateWords ? html` <span class="sub">${i.stateWords}</span>` : nothing}</li>`)}</ul>`}</div>
    <p class="sub" data-seat-ask-pointer style="margin-top:12px">${SWORDS.askInConversation(agent)} <a class="lnk" href=${ctx.href({ agent: `m:${machine}:${seat}`, tab: "conv" })}>${SWORDS.toConversation}</a></p>`, mount(el));
}

// ---- The paired machine: the seat's real Work and live Talk, through home's Core (server/places/machinequeue.mjs,
// machinetalk.mjs). Reused words are the Ask ones (Sending…, Delivered…, Not sent…, couldn't confirm) and machines.mjs's; the new lines say
// only what Studio knows, plus the one useful next step.

/** A time as the person reads it, in Studio's one format: the time of day in the viewer's own clock today, else '3 Dec'
 *  (day first, never 'Dec 3'). @param {number} t @param {number} [now] */
export function clockWord(t, now = Date.now()) {
  const d = new Date(t), today = new Date(now);
  return d.toDateString() === today.toDateString() ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : `${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}`;
}

export const WWORDS = Object.freeze({
  heading: (agent, machine) => `${agent}'s work on ${machine}`,
  empty: (agent) => `${agent} has nothing in its work.`,
  stale: (agent, machine, at) => `Couldn't read ${agent}'s work on ${machine} just now. Showing what it had at ${at}.`,
  unreadable: (agent, machine) => `Couldn't read ${agent}'s work on ${machine} just now.`,
  // A link (Needs you's answered card, Work across machines) named a row this seat doesn't have now.
  notHere: (agent, machine) => `That item isn't in ${agent}'s work on ${machine} now. It may have been handed on or closed.`,
  // The HOME machine's Core is the older one (its read-through lacks the queue): what still works is said, not a dead control.
  older: (agent) => `Reading ${agent}'s work needs a newer OpenRig on this machine. What ${agent} asks you still shows in Needs you.`,
  from: (who) => `From ${who}`,
  fromYou: "From you",
  answer: (/** @type {string} */ agent) => `${agent}'s answer`,
  fromAway: (who) => `From ${who} on another machine`,
  open: "Details", close: "Hide details",
  // Core's verbs on that row (hold, drop, resolve, annotate), each with the words Core records with it.
  hold: "Hold", drop: "Drop", resolve: "Resolve", annotate: "Add a note",
  holdAsk: "Why hold it?", dropAsk: "Why drop it?", resolveAsk: "Your decision", annotateAsk: "Your note",
  dropConfirm: (agent) => `Drop this request? ${agent} stops working on it.`, keep: "Keep it", send: "Send",
  done: (state, closure = null, agent = "The agent") => (closure === "canceled" ? `Dropped. ${agent} won't work on it.` : `Done. It's ${state} now.`),
  closed: "This request is already closed. Here's where it stands.",
  notParked: "This one isn't waiting on you, so nothing changed.",
  doneNoRead: "Done. Its new state couldn't be read yet.",
  unknown: (machine) => `We couldn't confirm that reached ${machine}. Check this request's state before trying again.`,
  changed: "This request changed since you opened it. Here it is now.",
  notDone: (said) => (said ? `Not done: ${said}` : "Not done. Try again in a moment."),
  unreachable: (machine) => `${machine} couldn't be reached just now, so nothing was done.`,
});
export const TWORDS = Object.freeze({
  noReach: (agent, machine) => `Talk can't reach ${agent} from this Studio. Open ${machine}'s own Studio to talk to it.`,
  // The seat asked about IS the one Talk can't reach, so "ask it" helps nobody; its own machine's Studio does.
  older: (agent, machine) => `Talk needs a newer OpenRig on this machine. Open ${machine}'s own Studio to talk to ${agent}.`,
  unavailable: (machine) => `${machine} couldn't be reached just now. Nothing was sent.`,
  // Its machine's OpenRig answered but refused the read (e.g. it doesn't accept this Studio's credential for it), or the read failed: the
  // Conversation's read-failure line (pairedConversationApi), never the "doesn't show here yet" line. No "just now": a
  // refused credential lasts.
  currentCant: (agent, machine) => `${agent}'s conversation couldn't be read from ${machine}.`,
  busy: (agent, machine) => `${agent} is waiting for an answer on ${machine}, so nothing was sent. Answer it there first, then send again.`,
  queued: (agent, machine) => `${agent} is waiting for an answer on ${machine}, so nothing was typed. Your message is kept in its queue instead, so sending it again would add it twice.`,
  gone: (agent, machine) => `${agent} isn't running on ${machine} right now, so nothing was sent.`,
  // An agent this Studio doesn't type into (its machine's list; never called "protected" on the page): Talk would type into its terminal,
  // so it isn't offered; Ask stays (a work item the agent picks up).
  typingOff: (agent, machine) => `You can watch ${agent} and send it work here. Typing into it is off in this Studio. To type into it, use a terminal on ${machine}.`,
  // While Studio can't read that machine's list, typing is off until it can.
  unchecked: (machine) => `Typing is off until ${machine} answers. Studio can't check this agent's settings right now.`,
  // Held by the agent's typing guard on its machine: for its own unsent text it goes by itself once that clears (the conversation's held
  // line, with the machine); otherwise it's held there and not typed later.
  heldBusy: (agent, machine) => `${agent}'s terminal input on ${machine} is busy, so this is waiting. It goes once the input is clear and activity settles.`,
  heldDraft: (agent, machine) => `${agent} has a half-typed message in its terminal on ${machine}, so this is waiting. It goes once that's sent or cleared.`,
  // The same, when OpenRig couldn't read its input there, or it waits behind an earlier held message: never "a half-typed message" it doesn't know of.
  heldUnknown: (agent, machine) => `OpenRig couldn't confirm ${agent}'s input on ${machine} is free, so this is waiting. It goes once it is.`,
  heldBehind: (agent, machine) => `An earlier message to ${agent} on ${machine} is still waiting, so this one waits too. It goes after that one.`,
  held: (agent, machine) => `OpenRig on ${machine} is holding this for ${agent} and won't type it by itself. Send it again later, or send it as a queue request.`,
});
/** Core's resolve settles only a row parked on a person or a typed gate (external:, fold:, auth:); another blocked row would be refused. */
export const resolvable = (/** @type {any} */ it) => it?.state === "blocked" && typeof it.blockedOn === "string"
  && (/^(external|fold|auth):/.test(it.blockedOn) || /^[^\s@]+@external(@[A-Za-z0-9._-]+)?$/.test(it.blockedOn));
/** A closed row takes no more actions. */
const CLOSED = new Set(["done", "failed", "canceled", "denied", "closed", "handed-off"]);
/** A row's line: "Done · 10:11", "In progress", capitalised, no leading dot. @param {any} i */
export function rowLine(i, now = Date.now()) {
  const s = String(i?.state ?? "unknown").replace(/-/g, " "), word = s.charAt(0).toUpperCase() + s.slice(1);
  return i?.updatedAt ? `${word} · ${clockWord(i.updatedAt, now)}` : word;
}
/** Who a row is from, as the person knows them: the seat's name, never its raw address; a sender on another machine says so (Studio
 *  can't name that machine from the sender's address, which carries that machine's own id). @param {unknown} from @param {string} machine */
export function fromWords(from, machine, me = "", named = null) {
  const parts = typeof from === "string" ? from.split("@") : [];
  if (!parts[0]) return "";
  // The viewer's own Ask ('From <id>…', their raw entity id): said as theirs.
  if (me && parts[1] === "external" && parts[0] === me) return WWORDS.fromYou;
  // A sender read apart from a namesake in the same list (named: Live's namesOf over the list's senders), as Live names it.
  const apart = named && parts[1] !== "external" ? named(from) : "", name = apart.includes(" · ") ? apart : parts[0];
  return parts.length >= 3 && parts[2] && parts[2] !== machine && parts[1] !== "external" ? WWORDS.fromAway(name) : WWORDS.from(name);
}

/** What the Work panel shows for the place server's answer (a pure model, so each state is tested).
 *  @returns {{ line: string, items: any[], older?: boolean, stale?: boolean, bookkeeping?: number }} */
export function workView(r, { agent, machine, now = Date.now() }) {
  if (!r || r.ok === false) return { line: WWORDS.unreadable(agent, machine), items: [] };
  if (r.state === "older") return { line: WWORDS.older(agent), items: [], older: true };
  if (r.state === "unreadable") return { line: WWORDS.unreadable(agent, machine), items: [] };
  const items = Array.isArray(r.items) ? r.items : [];
  // Core's own records (a recovery finding, a team notice, an answer row) are folded out of the list and counted, as fleet Work does.
  const bk = Number.isInteger(r.bookkeeping) && r.bookkeeping > 0 ? { bookkeeping: r.bookkeeping } : {};
  if (r.state === "stale") return { line: WWORDS.stale(agent, machine, clockWord(r.readAt, now)), items, stale: true, ...bk };
  return { line: items.length ? "" : WWORDS.empty(agent), items, ...bk };
}
/** An action's answer, as the person reads it; sameOp: a resend after an unknown answer keeps the action's operation id.
 *  @returns {{ words: string, keepText: boolean, reread: boolean, sameOp?: boolean }} */
export function actionWords(r, { machine, agent = "The agent" }) {
  if (r?.outcome === "done") return { words: r.item ? WWORDS.done(r.item.state, r.item.closure, agent) : WWORDS.doneNoRead, keepText: false, reread: !r.item };
  if (!r || r.status === 0 || r.outcome === "unknown" || (r.ok !== false && r.outcome === undefined)) return { words: WWORDS.unknown(machine), keepText: true, reread: true, sameOp: true };
  if (r.outcome === "older") return { words: WWORDS.older("this agent"), keepText: true, reread: false };
  if (r.why === "changed") return { words: WWORDS.changed, keepText: true, reread: true };
  if (r.why === "closed") return { words: WWORDS.closed, keepText: false, reread: true };
  if (r.why === "not-parked") return { words: WWORDS.notParked, keepText: true, reread: false };
  if (r.why === "machine-unreachable") return { words: WWORDS.unreachable(machine), keepText: true, reread: false };
  return { words: WWORDS.notDone(r.said ?? ""), keepText: true, reread: false };
}
/** What a send from Studio carries around the person's words (server/places/machinetalk.mjs sentText: a "From <who>, through Studio:" line
 *  when someone else typed it, and the answer-here line), taken off again on the way back, so the conversation shows the person's own
 *  words and the page matches its own bubble. */
/** How often another machine's agent's conversation is read while its tab is open (each read crosses to that machine). */
export const PAIRED_READ_MS = 8_000;
/** How often another machine's agent's state (its chip: working, idle, stopped) is read again while its page is open and visible. */
export const PAIRED_STATE_MS = 10_000;
export const TALK_TAIL = "\n\n(Answer here in this conversation; I read it from my Studio. No reply command is needed.)";
export const ownWords = (/** @type {unknown} */ text) => {
  let t = String(text ?? "");
  if (t.endsWith(TALK_TAIL)) t = t.slice(0, -TALK_TAIL.length);
  return t.replace(/^From [^\n]{1,200}, through Studio:\n/, "");
};
/** A message sent through Studio, as the conversation shows it: the person's own words, and, when someone else typed it (machinetalk's
 *  "From <who>, through Studio:" line), that person's name on it, never drawn as the viewer's own (truthful attribution in a shared room).
 *  @param {any} m */
/** A send typed at this computer by someone who isn't the viewer, when Studio knows no more about them. */
export const AT_THIS_COMPUTER = "Someone at this computer";
export const sentBy = (m, /** @type {string | null} */ typedAs = null) => {
  const raw = String(m?.text ?? ""), who = /^From ([^\n]{1,200}), through Studio:\n/.exec(raw)?.[1] ?? "";
  // The viewer's own sends carry their own From line where they go as someone else (machinetalk's typedAs): those are theirs.
  // "human@host" is machinetalk's name for this computer's person (a desk pick isn't a verified sender): said in words, never the address.
  return { ...m, text: ownWords(raw), ...(who && who !== typedAs ? { by: "person", byName: who === "human@host" ? AT_THIS_COMPUTER : who } : {}) };
};
/** Another machine's agent's Conversation, as the local one (index.mjs conversation()'s opts.api): its current session read through home's
 *  Core (?host=), its earlier sessions the same way, and a send through machinetalk (the seat as that machine lists it now, never a
 *  protected one, the verified sender). Answers come back in the local page's shapes, so it draws the same bubbles, Not sent with Retry and
 *  Not confirmed yet. Paths in its messages are that machine's, never links here. @param {any} ctx
 *  @param {{ machine: string, seat: string, agent: string, machineName?: string }} who */
/** A windowed answer's olderFrom and generation, when it has them. @param {any} c */
const windowOf = (c) => ({ ...(Number.isSafeInteger(c?.olderFrom) && c.olderFrom >= 0 ? { olderFrom: c.olderFrom } : {}),
  ...(typeof c?.generation === "string" && /^[0-9a-f]{16}$/.test(c.generation) ? { generation: c.generation } : {}) });
/** The query a page back adds, on both earlier routes and /current: before, after and generation (server/host.mjs pageBack). index.mjs uses
 *  it too. @param {any} page */
export const pageQuery = (page) => (page && Number.isSafeInteger(page.before) ? `before=${page.before}${Number.isSafeInteger(page.after) ? `&after=${page.after}` : ""}${
  typeof page.generation === "string" ? `&generation=${encodeURIComponent(page.generation)}` : ""}` : "");
/** A search's query: find, and where the last scan stopped (findUntil), the record's token, tools. @param {any} ask */
export const searchQuery = (ask) => (ask && typeof ask.find === "string" && ask.find ? `find=${encodeURIComponent(ask.find)}${Number.isSafeInteger(ask.findUntil) ? `&findUntil=${ask.findUntil}` : ""}${
  typeof ask.generation === "string" ? `&generation=${encodeURIComponent(ask.generation)}` : ""}${ask.tools === true ? "&tools=1" : ""}` : "");
/** A page forward's query (a search hit opened in place, then Show later messages): forward, forwardUntil, the record's token. @param {any} page */
export const forwardQuery = (page) => (page && Number.isSafeInteger(page.forward) ? `forward=${page.forward}${Number.isSafeInteger(page.forwardUntil) ? `&forwardUntil=${page.forwardUntil}` : ""}${
  typeof page.generation === "string" ? `&generation=${encodeURIComponent(page.generation)}` : ""}` : "");
export function pairedConversationApi(ctx, who, { onSession = /** @type {null | (() => void)} */ (null) } = {}) {
  const enc = encodeURIComponent, base = `/api/studio/machines/${enc(who.machine)}/agents/${enc(who.seat)}`;
  const talk = `/api/places/machinetalk/${enc(who.machine)}/${enc(who.seat)}/talk`;
  let canSend = /** @type {boolean | null} */ (null), session = /** @type {string | null} */ (null), typedAs = /** @type {string | null} */ (null);
  return {
    machineName: who.machineName ?? who.machine,   // the page names it in a slow link's words
    read: async (/** @type {any} */ o) => {
      const [c, t] = await Promise.all([Promise.resolve(ctx.api(`${base}/current`, o)).catch(() => null),
        canSend !== true ? Promise.resolve(ctx.api(`${talk}?only=typing`, o)).catch(() => null) : null]);
      // Only a check that answers on or off decides; one with no answer (or "unknown") leaves it unknown, so the box stays open (fail open).
      if (t && (t.typing === "on" || t.typing === "off")) canSend = t.typing === "on";
      if (typeof t?.typedAs === "string") typedAs = t.typedAs;
      // A read that never reached this Studio (status 0: a restart to add an app) or that a gateway answered for (unreached) says so, as a
      // local agent's does, so the Conversation's line stays blank under the shell's band (readLine). box-chat's code passes on (a read too
      // slow for the link has its own words on the page). Any other failure keeps its words only.
      if (!c || c.ok === false) return { ok: false, why: c?.why ?? TWORDS.currentCant(who.agent, who.machineName ?? who.machine),
        ...(c?.status === 0 || c?.unreached === true ? { status: c.status, unreached: c.unreached === true } : {}),
        ...(typeof c?.error === "string" ? { error: c.error } : {}) };
      // The seat stopped or started while the tab is open: the page reads its state again (its chip and About).
      const now = c.none === true ? "none" : "live";
      if (session !== null && session !== now) onSession?.();
      session = now;
      const messages = Array.isArray(c.messages) ? c.messages.map((/** @type {any} */ m) => (m?.from === "me" ? sentBy(m, typedAs) : m)) : [];
      // Its read is the current session's newest window: olderFrom says where it goes further back (the page's Show earlier messages).
      // Typing off there (the check said so): the locked box's tooltip names that machine (index.mjs requestOnlyHint).
      return { ...(canSend === null ? {} : { canSend }), ...(canSend === false ? { typing: "off", machine: who.machineName ?? who.machine } : {}), messages, ...windowOf(c) };
    },
    // A page back through the current session: the window ending at page.before (index.mjs olderPage). A seat that stopped since has no
    // current session to page through: said as the record that changed.
    older: async (/** @type {any} */ page, /** @type {any} */ o) => {
      const c = await Promise.resolve(ctx.api(`${base}/current?${pageQuery(page)}`, o)).catch(() => null);
      if (!c || c.ok === false) return { ok: false, ...(typeof c?.error === "string" ? { error: c.error } : {}) };
      if (c.none === true || !Array.isArray(c.messages)) return { ok: false, error: "record_changed" };
      // A page sent without its token (an older reader there) is kept marked unconfirmed, so it's shown and never counts as read.
      return { ok: true, messages: c.messages.map((/** @type {any} */ m) => (m?.from === "me" ? sentBy(m, typedAs) : m)), ...windowOf(c), ...(c.unconfirmed === true ? { unconfirmed: true } : {}) };
    },
    // Search in the current session, and a page forward from a hit (index.mjs conversation()): the same answers as a local agent's.
    search: async (/** @type {any} */ ask, /** @type {any} */ o) => (await Promise.resolve(ctx.api(`${base}/current?${searchQuery(ask)}`, o)).catch(() => null)) ?? { ok: false },
    later: async (/** @type {any} */ page, /** @type {any} */ o) => {
      const c = await Promise.resolve(ctx.api(`${base}/current?${forwardQuery(page)}`, o)).catch(() => null);
      if (!c || c.ok === false || !Array.isArray(c.messages)) return { ok: false, ...(typeof c?.error === "string" ? { error: c.error } : {}) };
      return { ok: true, messages: c.messages.map((/** @type {any} */ m) => (m?.from === "me" ? sentBy(m, typedAs) : m)), ...(Number.isSafeInteger(c.laterFrom) ? { laterFrom: c.laterFrom } : {}), ...(c.unconfirmed === true ? { unconfirmed: true } : {}) };
    },
    send: async (/** @type {{ text: string }} */ { text }) => {
      const r = await Promise.resolve(ctx.api(talk, { method: "POST", body: { text } })).catch(() => null);
      if (r?.outcome === "delivered") return { ok: true, delivered: true };
      // No answer, a gateway's 5xx (machinetalk's send can run longer than the edge waits), or no outcome at all: it may have arrived, so it's
      // "Not confirmed yet", never "Not sent" with Retry.
      if (!r || r.status === 0 || r.outcome === "unknown" || (r.outcome === undefined && (r.ok !== false || Number(r.status) >= 500))) return { unknown: true };
      // Held on that machine for the agent's half-typed message: Core types it there by itself, so it's the held bubble, never Retry (a second
      // send would be typed too). No held id: a held message on another machine can't be cancelled from here.
      // heldLine: the bubble's line, naming the machine it's held on (the conversation's own lines don't know it).
      if (r.outcome === "held" && r.waits === true) { const line = talkWords(r, { agent: who.agent, machine: who.machineName ?? who.machine }).words;
        return { ok: false, held: true, waits: true, ...(typeof r.code === "string" ? { code: r.code } : {}), heldLine: line, why: line }; }
      return { ok: false, why: talkWords(r, { agent: who.agent, machine: who.machineName ?? who.machine }).words };
    },
    sessions: (/** @type {any} */ o) => ctx.api(`${base}/sessions`, o),
    earlier: (/** @type {string} */ id, /** @type {any} */ o, /** @type {any} */ page) => ctx.api(`${base}/earlier?session=${enc(id)}${pageQuery(page) ? `&${pageQuery(page)}` : ""}`, o),
    // machinetalk adds its own lines to what's sent, so the box takes no more than that send can carry.
    // No delivery id crosses machines yet, so a repeat can't be told apart: the page says so before a second send.
    // Its messages' paths, files and app links are that machine's: never looked up or linked here.
    // A picture with a message: saved on that machine through this machine's Core, its path in the message (as for a local agent).
    picture: (/** @type {string} */ data) => ctx.api(`${base}/picture`, { method: "POST", body: { data } }),
    pictureUrl: (/** @type {string} */ name) => `${base}/picture/${enc(name)}`,
    latest: null, pathLinks: false, localFiles: false, appLinks: false, maxText: TALK_MAX, oneDelivery: false,
    // Each read crosses to that machine (its agents, then two reads there), so it's read on a slower clock than a local agent.
    plainMs: PAIRED_READ_MS,
    // What the page says while it waits (the kit's waiting()): the machine named, as the read crosses to it.
    reading: `Reading ${who.agent}'s conversation on ${who.machineName ?? who.machine}…`,
  };
}
/** The held reasons that mean the agent's own input holds text (Core's draft_input_busy, and _changed: more than OpenRig's paste in it). */
export const DRAFT_CODES = new Set(["draft_input_busy", "draft_input_changed"]);
/** A Talk send's answer, as the person reads it; never "failed" for anything that may have arrived. */
export function talkWords(r, { agent, machine }) {
  const o = r?.outcome;
  if (o === "delivered") return { words: SWORDS.sent(agent, machine), keepText: false, poll: true };
  if (!r || r.status === 0 || o === "unknown" || (r.ok !== false && o === undefined)) return { words: SWORDS.unknown(agent), keepText: true, poll: !!r?.sentLine, holdButton: true };
  if (o === "auth" || o === "ssh") return { words: TWORDS.noReach(agent, machine), keepText: true, poll: false };
  if (o === "older") return { words: TWORDS.older(agent, machine), keepText: true, poll: false };
  if (o === "unavailable") return { words: TWORDS.unavailable(machine), keepText: true, poll: false };
  if (o === "busy") return { words: TWORDS.busy(agent, machine), keepText: true, poll: false };
  if (o === "held") return r?.waits === true ? { words: (r?.code === "draft_input_busy" ? TWORDS.heldBusy : r?.code === "draft_input_changed" ? TWORDS.heldDraft : r?.code === "draft_held_behind_earlier" ? TWORDS.heldBehind : TWORDS.heldUnknown)(agent, machine), keepText: false, poll: false }
    : { words: TWORDS.held(agent, machine), keepText: true, poll: false };
  if (o === "queued") return { words: TWORDS.queued(agent, machine), keepText: false, poll: false };
  if (o === "gone") return { words: TWORDS.gone(agent, machine), keepText: true, poll: false };
  if (o === "machine") return { words: "That machine isn't connected to your Studio.", keepText: true, poll: false };
  if (o === "typing-off") return { words: TWORDS.typingOff(agent, machine), keepText: true, poll: false };
  if (o === "unchecked") return { words: TWORDS.unchecked(machine), keepText: true, poll: false };
  return { words: SWORDS.failed, keepText: true, poll: false };
}

const opId = () => `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const base = (machine, seat) => `/api/places/machinequeue/${encodeURIComponent(machine)}/${encodeURIComponent(seat)}/work`;


/** The seat's Work: its real queue on that machine, each row's details and Core's actions on it; then what it needs from you, and Ask.
 *  @param {Element | null} el @param {{ machine: string, seat: string, agent: string, machineName?: string }} who @param {any} ctx @param {AbortSignal} signal */
export async function drawSeatWork(el, who, ctx, signal) {
  if (!el) return;
  render(html`<div data-seat-work-picked></div><div data-seat-work-list></div><div data-seat-items-slot></div>`, mount(el));
  const list = /** @type {Element} */ (el.querySelector("[data-seat-work-list]"));
  await drawWorkList(list, who, ctx, signal);
  if (signal.aborted) return;
  // A link to one row here (&item=<qitemId>: Needs you's answered card, Work across machines) opens that row, once, on arrival.
  const picked = pickedItem();
  if (picked) await openPicked(el, list, picked, who, ctx, signal);
  if (signal.aborted) return;
  drawSeatItems(el.querySelector("[data-seat-items-slot]"), who, ctx, signal);
}

const ITEM_ID = /^qitem-[A-Za-z0-9-]{1,120}$/;
/** The row a link names (?item=), when it's a row id. */
export const pickedItem = (search = typeof location === "undefined" ? "" : location.search) => {
  const v = new URLSearchParams(search).get("item"); return v && ITEM_ID.test(v) ? v : null; };
/** Open the named row: its details in the list when the list has it, else read on its own above the list (a closed or older row the
 *  list doesn't carry); a row this seat doesn't have says so, never "couldn't read". */
export async function openPicked(/** @type {Element} */ el, /** @type {Element} */ list, /** @type {string} */ id, who, ctx, /** @type {AbortSignal} */ signal) {
  const btn = /** @type {HTMLElement | null} */ (list.querySelector(`[data-work-open="${CSS.escape(id)}"]`));
  const stale = list.querySelector("[data-seat-work]")?.getAttribute("data-stale") === "1";
  if (btn) {
    if (btn.getAttribute("aria-expanded") !== "true") await toggleDetail(list, btn, who, ctx, signal, stale);
    btn.closest("[data-work-item]")?.scrollIntoView?.({ block: "center" });
    return;
  }
  const slot = /** @type {HTMLElement | null} */ (el.querySelector("[data-seat-work-picked]"));
  if (!slot) return;
  const r = await ctx.api(`${base(who.machine, who.seat)}/${encodeURIComponent(id)}`, { signal }).catch(() => null);
  if (signal.aborted) return;
  if (r?.ok === false && r.outcome === "refused" && r.why === "item") {
    render(html`<p class="muted" role="status" data-work-not-here>${WWORDS.notHere(who.agent, who.machineName || "that machine")}</p>`, mount(slot)); return; }
  render(html`<div class="card" data-work-picked-row style="padding:12px 16px;margin-bottom:12px"><div data-work-detail=${id}></div></div>`, mount(slot));
  await drawDetail(/** @type {HTMLElement} */ (slot.querySelector(`[data-work-detail]`)), id, who, ctx, signal, stale);
}

/** The Work list itself, read and drawn (again after an Ask). */
async function drawWorkList(/** @type {Element} */ list, who, ctx, /** @type {AbortSignal} */ signal) {
  const machineName = who.machineName || "that machine";
  const r = await ctx.api(base(who.machine, who.seat), { signal }).catch(() => null);
  if (signal.aborted) return;
  const v = workView(r, { agent: who.agent, machine: machineName });
  const me = typeof r?.me === "string" ? r.me : "";
  const named = namesOf((v.items ?? []).map((/** @type {any} */ i) => i.from).filter((/** @type {unknown} */ f) => typeof f === "string"));
  const row = (/** @type {any} */ i) => html`<li class="v2a-workrow" data-work-item=${i.id} style="padding:8px 0;border-top:1px solid var(--line)">
    <div class="row sb"><span><b>${i.summary || i.id}</b> <span class="sub" data-work-state>${rowLine(i)}</span></span>
      <button class="or-act" type="button" data-work-open=${i.id} aria-expanded="false">${WWORDS.open}</button></div>
    ${fromWords(i.from, who.machine, me, named) ? html`<p class="sub" style="margin:2px 0 0">${fromWords(i.from, who.machine, me, named)}</p>` : nothing}<div data-work-detail=${i.id} hidden></div></li>`;
  render(html`<div class="card" data-seat-work data-stale=${v.stale ? "1" : "0"} style="padding:12px 16px">
      <h3 class="lab" style="margin:0 0 8px">${WWORDS.heading(who.agent, machineName)}</h3>
      ${v.line ? html`<p class="muted" role="status" data-work-line>${v.line}</p>` : nothing}
      ${v.items.length ? html`<ul style="list-style:none;margin:0;padding:0;${v.stale ? "opacity:.75" : ""}">${v.items.map(row)}</ul>` : nothing}
      ${v.bookkeeping ? html`<p class="muted" data-seat-bookkeeping style="margin:8px 0 0">${FWORDS.bookkeeping(v.bookkeeping)}</p>` : nothing}</div>`, mount(list));
  // Read-only while stale: its rows show what it had, and an action waits for a fresh read (the server refuses one anyway).
  for (const b of list.querySelectorAll("[data-work-open]")) b.addEventListener("click", () => toggleDetail(list, /** @type {HTMLElement} */ (b), who, ctx, signal, !!v.stale));
}


async function toggleDetail(/** @type {Element} */ el, /** @type {HTMLElement} */ btn, who, ctx, signal, stale) {
  const id = String(btn.dataset.workOpen), box = /** @type {HTMLElement} */ (el.querySelector(`[data-work-detail="${CSS.escape(id)}"]`));
  if (!box) return;
  const open = btn.getAttribute("aria-expanded") === "true";
  btn.setAttribute("aria-expanded", open ? "false" : "true"); btn.textContent = open ? WWORDS.open : WWORDS.close; box.hidden = open;
  if (!open) await drawDetail(box, id, who, ctx, signal, stale);
}

/** @param {{ verb: string, text: string, op: string } | null} [keep] the person's words after an unknown or changed answer, carried through the re-read */
async function drawDetail(/** @type {HTMLElement} */ box, id, who, ctx, signal, stale, said = "", keep = null) {
  const machineName = who.machineName || "that machine";
  const r = await ctx.api(`${base(who.machine, who.seat)}/${encodeURIComponent(id)}`, { signal }).catch(() => null);
  if (signal.aborted) return;
  if (!r || r.ok === false || !r.item) { render(html`<p class="muted" role="status">${r?.outcome === "older" ? WWORDS.older(who.agent) : WWORDS.unreadable(who.agent, machineName)}</p>`, mount(box)); return; }
  const it = r.item, verbs = CLOSED.has(it.state) ? [] : ["hold", "drop", "annotate", ...(resolvable(it) ? ["resolve"] : [])];
  // The row's own line in the list says its state as this read has it (it was the list's state until now).
  const line = box.closest("[data-work-item]")?.querySelector("[data-work-state]");
  if (line) line.textContent = rowLine(it);
  render(html`<div class="v2a-workdetail" style="padding:8px 0 4px">
      ${said ? html`<p class="sub" role="status" data-work-said>${said}</p>` : nothing}
      ${it.body ? html`<p style="white-space:pre-wrap;margin:4px 0">${it.body}</p>` : nothing}
      ${it.questions.length ? html`<ul class="sub">${it.questions.map((q) => html`<li>${q}</li>`)}</ul>` : nothing}
      ${it.answer ? html`<p class="lab" style="margin:8px 0 0" data-work-answer-label>${WWORDS.answer(who.agent)}</p><p style="white-space:pre-wrap;margin:4px 0" data-work-answer>${it.answer}</p>` : nothing}
      ${stale || !verbs.length ? nothing : html`<p class="row" data-work-verbs>${verbs.map((vb) => html`<button class="btn ghost sm" type="button" data-work-verb=${vb}>${WWORDS[vb]}</button>`)}</p>
        <form data-work-act hidden><label><span class="lab" data-work-ask></span><textarea rows="2" maxlength="2000" style="width:100%;margin-top:4px"></textarea></label>
          <p class="sub" data-work-confirm hidden></p>
          <p class="row"><button class="btn ghost sm" type="button" data-work-keep>${WWORDS.keep}</button><button class="btn sm" type="submit" data-work-send>${WWORDS.send}</button><span class="sub" role="status" data-work-status></span></p></form>`}</div>`, mount(box));
  if (stale || !verbs.length) return;
  const form = /** @type {HTMLFormElement} */ (box.querySelector("[data-work-act]")), area = /** @type {HTMLTextAreaElement} */ (form.querySelector("textarea"));
  const send = /** @type {HTMLButtonElement} */ (form.querySelector("[data-work-send]")), status = /** @type {HTMLElement} */ (form.querySelector("[data-work-status]"));
  let verb = "", op = "";
  // One operation id per chosen action (Core answers a retried resolve from its record by it; see machinequeue.mjs).
  const choose = (/** @type {string} */ v, /** @type {string} */ o) => {
    verb = v; op = o;
    /** @type {HTMLElement} */ (form.querySelector("[data-work-ask]")).textContent = WWORDS[`${verb}Ask`];
    const confirm = /** @type {HTMLElement} */ (form.querySelector("[data-work-confirm]"));
    confirm.hidden = verb !== "drop"; confirm.textContent = verb === "drop" ? WWORDS.dropConfirm(who.agent) : "";
    send.textContent = verb === "drop" ? WWORDS.drop : WWORDS.send; send.classList.toggle("danger", verb === "drop");
    form.hidden = false; status.textContent = ""; send.disabled = false;
  };
  for (const b of box.querySelectorAll("[data-work-verb]")) b.addEventListener("click", () => { choose(String(/** @type {HTMLElement} */ (b).dataset.workVerb), opId()); area.focus(); });
  // After an unknown or changed answer the row is read again, and the person's words come back with it (the goal: retain their text and
  // reconcile before any explicit retry); nothing is sent until they choose to.
  if (keep && verbs.includes(keep.verb)) { choose(keep.verb, keep.op); area.value = keep.text; }
  form.querySelector("[data-work-keep]")?.addEventListener("click", () => { form.hidden = true; });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = area.value.trim(); if (!text || !verb) { area.focus(); return; }
    send.disabled = true; status.textContent = SWORDS.sending;
    const a = await ctx.api(`${base(who.machine, who.seat)}/${encodeURIComponent(id)}`, { method: "POST", body: { verb, text, revision: it.revision, operationId: op } }).catch(() => null);
    const w = actionWords(a, { machine: machineName, agent: who.agent });
    // Done or changed: the row as it is now. Unknown: its state read again before anything else, and the words stay; never re-sent here.
    if (!w.keepText || w.reread) return drawDetail(box, id, who, ctx, signal, stale, w.words, w.keepText ? { verb, text, op: w.sameOp ? op : opId() } : null);
    status.textContent = w.words; send.disabled = false;
  });
}
