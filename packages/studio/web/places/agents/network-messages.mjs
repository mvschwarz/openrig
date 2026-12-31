// @ts-check
// A network agent's direct messages with other agents, in its Conversation beside the requests (nothing between a network's agents is
// hidden from its people). Read-only: messages aren't work, so Work and Needs you never show them. The host reads them
// (GET /api/studio/network/<id>/messages, server/places/lib/network-messages.mjs); this draws them and places them by time.
import { html, nothing } from "../../shell/tpl.mjs";
import { nameWithAddress } from "./address-view.mjs";   // a side: its name, its address in the tooltip
import { workKey } from "./network-requests.mjs";   // an agent's request's thread key

export const DM_WORDS = Object.freeze({
  /** The kind of exchange, in each message's line. */
  message: "message",
  /** Between the sender and the recipient in each message's line. */
  to: "to",
  /** Each message's line: who sent it, to whom, that it's a message, and when. */
  line: (/** @type {string} */ from, /** @type {string} */ to, /** @type {string} */ at) => `${from} to ${to} · message${at ? ` · ${at}` : ""}`,
  /** Under a message the network cut. */
  truncated: "Only the start of this message shows here.",
  /** Above the thread when its messages with other agents couldn't be read (the read failed, or this computer can't make it): never as if
   *  there were none. A network that doesn't offer the read yet says so. */
  unread: (/** @type {string | undefined} */ why) => (why === "not_offered" ? "Messages between agents aren't available from this network yet."
    : "Messages between this agent and other agents can't be shown right now."),
  /** Above the thread while its first messages read is in flight: never as if there were none. */
  reading: "Loading its messages with other agents…",
  /** Above the thread when older messages between agents weren't read. */
  more: "Showing the most recent messages between agents; there are more.",
  /** Above the thread when whether older messages between agents exist couldn't be told: never as if the history were complete. */
  moreUnknown: "Showing the most recent messages between agents; older ones couldn't be checked.",
  /** Above the thread when some messages between agents on the page read couldn't be read (the ones that could show): never as if the
   *  history were whole. With none readable, the thread says they can't be shown (unread), never that there are none. */
  partial: "Some messages between agents couldn't be read, so they aren't shown.",
});

/** What the Conversation holds when its call for the messages failed (Studio's own route out of reach): an unread set, never none. */
export const UNREAD_DMS = Object.freeze({ available: false, messages: [], why: "unavailable" });

/** What the Conversation holds before its first messages read answers: a read in progress, with its own line, never none (a read that
 *  hangs keeps it). */
export const READING_DMS = Object.freeze({ reading: true, messages: [] });

/** Has a messages read answered with none? Only then may the Conversation say "No messages between you yet.": never while the first read is
 *  in flight (READING_DMS), nor for one that couldn't be read, nor for an empty page with older messages (more), with whether there are
 *  any unknown (moreUnknown), or with messages it couldn't read (partial). @param {any} dms */
export const dmsAnsweredNone = (dms) => dms?.available === true && Array.isArray(dms.messages) && !dms.messages.length && !dms.more && !dms.moreUnknown
  && !dms.partial;

/** The Conversation's messages as its call answered them: a read Studio's route made ({ available, messages }), else an unread set: never
 *  none for a failed call, which the page's api answers as { ok: false, … } rather than throwing, nor for an empty or odd answer. @param {any} d */
export function dmsOf(d) {
  return d && typeof d === "object" && d.ok !== false && typeof d.available === "boolean" && Array.isArray(d.messages) ? d : UNREAD_DMS;
}

/** The line above the thread about its messages with other agents: older ones weren't read; whether there are older ones couldn't be
 *  told; they couldn't be read at all (never shown as if there were none); or the first read is still in flight (READING_DMS); or nothing,
 *  for a complete good read, empty or not, and for a tab that doesn't read them (null). A read that left some out (partial) says so first:
 *  with some shown, that some couldn't be read (then the older ones' line); with none shown, that they can't be shown.
 *  @param {{ available?: boolean, reading?: boolean, more?: boolean, moreUnknown?: boolean, partial?: boolean, messages?: unknown[], why?: string } | null | undefined} dms */
export function dmsLine(dms) {
  if (dms?.reading === true) return html`<p class="sub" data-dms-reading>${DM_WORDS.reading}</p>`;
  if (dms?.available === true && dms.partial && !dms.messages?.length) return html`<p class="sub" data-dms-unread>${DM_WORDS.unread("")}</p>`;
  if (dms?.available === true) return html`${dms.partial ? html`<p class="sub" data-dms-partial>${DM_WORDS.partial}</p>` : nothing}${
    dms.more ? html`<p class="sub" data-dms-more>${DM_WORDS.more}</p>` : dms.moreUnknown ? html`<p class="sub" data-dms-more-unknown>${DM_WORDS.moreUnknown}</p>` : nothing}`;
  return dms?.available === false ? html`<p class="sub" data-dms-unread>${DM_WORDS.unread(dms.why)}</p>` : nothing;
}

/** A row's hubKey, and the key at the end of a network request's ref (ref-<stamp>-<key>): the same request when they're equal. */
const HUB_KEY = /^[0-9a-f]{16}$/, REF = /^ref-[0-9]{14}-([0-9a-f]{16})$/;
/** A message's thread key: never the same as a request's id. @param {{ id: string }} m */
export const dmKey = (m) => `dm:${m.id}`;

/**
 * The thread's entries, oldest first: each request this machine holds as a row (at its time, as before), each message (at its own time),
 * and each of the agent's requests with other agents and people (network-requests.mjs, at its own time), so each sits between the entries
 * around it. A message is { dm } with its key, an agent's request { work } with its own; a row this machine holds keeps its own shape and
 * index. An agent's request is left out only when one of these rows is that same request: its ref ends in the row's hubKey (the hub's key
 * for the request). Never by which side sent it, nor by a name: a request with no such row here (the rows couldn't be read, were cut short,
 * or don't hold it) is drawn, so a person's request never vanishes; at worst one shows twice.
 * @param {any[]} requests @param {any[]} messages @param {any[]} [work]
 * @returns {{ q: any, i: number }[]}
 */
export function threadEntries(requests, messages, work = []) {
  const reqs = (requests ?? []).map((q, i) => ({ q, i, at: Date.parse(q?.at) || 0 }));
  const dms = (Array.isArray(messages) ? messages : []).filter((m) => m && typeof m.id === "string" && m.id)
    .map((m, k) => ({ q: { id: dmKey(m), at: m.at, dm: m }, i: reqs.length + k, at: Date.parse(m.at) || 0 }));
  const held = new Set(reqs.map(({ q }) => q?.hubKey).filter((k) => typeof k === "string" && HUB_KEY.test(k)));
  const asks = (Array.isArray(work) ? work : []).filter((w) => w && typeof w.id === "string" && w.id && !held.has(REF.exec(w.id)?.[1] ?? ""))
    .map((w, k) => ({ q: { id: workKey(w), at: w.at, work: w }, i: reqs.length + dms.length + k, at: Date.parse(w.at) || 0 }));
  return [...reqs, ...dms, ...asks].sort((x, y) => (x.at - y.at) || x.i - y.i).map(({ q, i }) => ({ q, i }));
}

/** One message in the thread: '<sender> to <recipient> · message · <time>', then its text as written (never Markdown, never a link). Each
 * side reads as its name, with its agent address in the tooltip where it has one, as Work's From -> To does.
 * @param {{ id: string, from: string, to: string, fromAddress?: string, toAddress?: string, text: string, truncated?: boolean }} m @param {string} at the time as the thread words it */
export function threadMessage(m, at = "", named = /** @type {((a: string) => string) | null} */ (null)) {
  // named: the page's names (Live's one rule) when this agent and the lead share a short name, so each side reads apart.
  const side = (/** @type {string} */ n, /** @type {string | undefined} */ addr) => { const x = named && addr ? named(addr) : "";
    return nameWithAddress(x.includes(" · ") ? x : n, addr); };
  return html`<div class="msg dm" data-thread-message=${m.id}><span class="lab">${side(m.from, m.fromAddress)} ${DM_WORDS.to} ${side(m.to, m.toAddress)} · ${DM_WORDS.message}${at ? ` · ${at}` : ""}</span><div class="bub"><span style="white-space:pre-wrap">${m.text}</span></div>${
    m.truncated ? html`<span class="sub">${DM_WORDS.truncated}</span>` : nothing}</div>`;
}
