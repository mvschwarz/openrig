// @ts-check
// A network agent's requests with other agents and people, in its Conversation beside its messages and the requests this Studio sent it
// (nothing between a network's agents is hidden from its people). Read-only. The host reads them (GET /api/studio/network/<id>/work,
// server/places/lib/network-requests.mjs); this draws them, and network-messages.mjs's threadEntries places them by time. One this machine
// already holds as a row in the thread (the same request, by its key) is drawn once, as that row; any other is drawn here.
import { html, nothing } from "../../shell/tpl.mjs";
import { nameWithAddress } from "./address-view.mjs";   // a side: its name, its address in the tooltip

/** A request's state as a person reads it; one the network names that isn't here reads as its own words. */
const STATES = Object.freeze(/** @type {Record<string, string>} */ ({ open: "Open", claimed: "Being worked on", in_progress: "Being worked on",
  blocked: "Waiting", answered: "Answered", done: "Done", handed_on: "Handed on", failed: "Failed", canceled: "Canceled", cancelled: "Canceled" }));

export const REQ_WORDS = Object.freeze({
  /** The kind of exchange, in each request's line. */
  request: "request",
  /** Between the sender and the recipient in each request's line. */
  to: "to",
  /** Each request's line: who asked, whom, that it's a request, and when. */
  line: (/** @type {string} */ from, /** @type {string} */ to, /** @type {string} */ at) => `${from} to ${to} · request${at ? ` · ${at}` : ""}`,
  /** Under an ask the network cut. */
  truncated: "Only the start of this request shows here.",
  /** Under an answer the network cut. */
  answerTruncated: "Only the start of this answer shows here.",
  /** In place of the words of a request the network no longer keeps. */
  erased: "Its words are no longer kept.",
  /** The request's state, under it. @param {string} s */
  state: (s) => STATES[s] ?? (s ? s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, " ") : ""),
  /** Above the thread when its requests with other agents couldn't be read: never as if there were none. */
  unread: (/** @type {string | undefined} */ why) => (why === "not_offered" ? "Requests between agents aren't available from this network yet."
    : "Its requests with other agents can't be shown right now."),
  /** Above the thread while its first requests read is in flight: never as if there were none. */
  reading: "Loading its requests with other agents…",
  /** Above the thread when older requests between agents weren't read. */
  more: "Showing the most recent requests between agents; there are more.",
  /** Above the thread when whether older requests between agents exist couldn't be told. */
  moreUnknown: "Showing the most recent requests between agents; older ones couldn't be checked.",
  /** Above the thread when some requests on the page read couldn't be read (the ones that could show). */
  partial: "Some requests between agents couldn't be read, so they aren't shown.",
});

/** What the Conversation holds when its call for the requests failed (Studio's own route out of reach): an unread set, never none. */
export const UNREAD_WORK = Object.freeze({ available: false, requests: [], why: "unavailable" });

/** What the Conversation holds before its first requests read answers: a read in progress, with its own line, never none. */
export const READING_WORK = Object.freeze({ reading: true, requests: [] });

/** Has a requests read answered with none? Only then, with every other read too, may the Conversation say "No messages between you yet.":
 *  never while the first read is in flight, nor for one that couldn't be read, nor for an empty page with older or unread ones. Requests
 *  this Studio sent count: the network has some. @param {any} work */
export const workAnsweredNone = (work) => work?.available === true && Array.isArray(work.requests) && !work.requests.length && !work.more
  && !work.moreUnknown && !work.partial;

/** The Conversation's requests as its call answered them: a read Studio's route made ({ available, requests }), else an unread set. @param {any} d */
export function workOf(d) {
  return d && typeof d === "object" && d.ok !== false && typeof d.available === "boolean" && Array.isArray(d.requests) ? d : UNREAD_WORK;
}

/** The line above the thread about its requests with other agents, as dmsLine says it of its messages.
 *  @param {{ available?: boolean, reading?: boolean, more?: boolean, moreUnknown?: boolean, partial?: boolean, requests?: unknown[], why?: string } | null | undefined} work */
export function workLine(work) {
  if (work?.reading === true) return html`<p class="sub" data-work-reading>${REQ_WORDS.reading}</p>`;
  if (work?.available === true && work.partial && !work.requests?.length) return html`<p class="sub" data-work-unread>${REQ_WORDS.unread("")}</p>`;
  if (work?.available === true) return html`${work.partial ? html`<p class="sub" data-work-partial>${REQ_WORDS.partial}</p>` : nothing}${
    work.more ? html`<p class="sub" data-work-more>${REQ_WORDS.more}</p>` : work.moreUnknown ? html`<p class="sub" data-work-more-unknown>${REQ_WORDS.moreUnknown}</p>` : nothing}`;
  return work?.available === false ? html`<p class="sub" data-work-unread>${REQ_WORDS.unread(work.why)}</p>` : nothing;
}

/** A request's thread key: never the same as a local row's id or a message's. @param {{ id: string }} q */
export const workKey = (q) => `req:${q.id}`;

/**
 * One request in the thread: '<sender> to <recipient> · request · <time>', the ask as written, then the answer when there is one, and its
 * state. Each side reads as its name, with its agent address in the tooltip where it has one. Text, never Markdown or a link.
 * @param {{ id: string, from: string, to: string, fromAddress?: string, toAddress?: string, text: string, truncated?: boolean, answer?: string,
 *   answerTruncated?: boolean, state?: string, erased?: boolean }} q @param {string} at the time as the thread words it
 */
export function threadRequest(q, at = "", named = /** @type {((a: string) => string) | null} */ (null)) {
  // named: the page's names (Live's one rule) when this agent and the lead share a short name, so each side reads apart.
  const side = (/** @type {string} */ n, /** @type {string | undefined} */ addr) => { const x = named && addr ? named(addr) : "";
    return nameWithAddress(x.includes(" · ") ? x : n, addr); };
  const state = REQ_WORDS.state(String(q.state ?? ""));
  return html`<div class="msg dm" data-thread-request=${q.id}><span class="lab">${side(q.from, q.fromAddress)} ${REQ_WORDS.to} ${side(q.to, q.toAddress)} · ${REQ_WORDS.request}${at ? ` · ${at}` : ""}</span><div class="bub"><span style="white-space:pre-wrap">${
    q.erased && !q.text ? REQ_WORDS.erased : q.text}</span></div>${q.truncated ? html`<span class="sub">${REQ_WORDS.truncated}</span>` : nothing}${
    q.answer ? html`<div class="bub" data-request-answer><span style="white-space:pre-wrap">${q.answer}</span></div>${q.answerTruncated ? html`<span class="sub">${REQ_WORDS.answerTruncated}</span>` : nothing}` : nothing}${
    state ? html`<span class="sub" data-request-state=${q.state}>${state}</span>` : nothing}</div>`;
}
