// @ts-check
// A network agent's requests with other agents and people (asked of it, asked by it, its questions to its person), for its Conversation
// beside its messages (web/places/agents/network-requests.mjs): Core's GET /api/network/requests, which reads them through the enrolled
// account with that installation's key. Read-only; it never claims, answers or makes a request. Read exactly as its messages are
// (network-messages.mjs readAgentExchanges): the agent by its current connection only, through the network of the same roster read; anything
// that isn't a good read is unavailable with its reason, never none.
//
// The page gets each request's ref (its id), when it was made, each side's name and, where it has one, its agent address, the ask, the
// answer, the state, and whether either was cut; never a connection id. A request this Studio's own seat sent is marked fromHere: it's in
// the Conversation already as the local row its composer made (which carries its Waiting and settling), so the page doesn't draw it twice.
// Which seats are this Studio's own comes from the network module, on the same read as the agent's connection (connectionOf's ownSeats:
// the binding's seat, wherever the hub lists its connection now).

import { readAgentExchanges, line, nameOf, addressOf, TEXT_MAX } from "./network-messages.mjs";

const STATE = /^[a-z][a-z_]{0,39}$/;

/** A side as a person reads it: a person's own side (sender) by the person's name, else as a message side is named. @param {any} s */
const sideName = (s) => (s?.sender === true ? line(s?.display, 200) || line(s?.label, 200) || "A person" : nameOf(s));

/** Whether a side is one of this Studio's own seats, by the seat or address the account gives it (never a name, never a person's own side).
 *  @param {any} s @param {Set<string>} own */
const isOwn = (s, own) => s?.sender !== true && [s?.seat, s?.address].some((v) => typeof v === "string" && own.has(v));

/** One of Core's requests as the page gets it, or null. @param {any} q @param {Set<string>} own */
function project(q, own) {
  const id = line(q?.ref, 120), at = line(q?.created_at, 40);
  if (!id || !at || !Number.isFinite(Date.parse(at))) return null;
  const text = typeof q?.request?.text === "string" ? q.request.text : "", answer = typeof q?.answer?.text === "string" ? q.answer.text : "";
  const fromAddress = q.from?.sender === true ? "" : addressOf(q.from), toAddress = q.to?.sender === true ? "" : addressOf(q.to);
  return { id, at, from: sideName(q.from), to: sideName(q.to), ...(fromAddress ? { fromAddress } : {}), ...(toAddress ? { toAddress } : {}),
    text: text.slice(0, TEXT_MAX), ...(q.request?.truncated === true || text.length > TEXT_MAX ? { truncated: true } : {}),
    ...(answer ? { answer: answer.slice(0, TEXT_MAX), ...(q.answer?.truncated === true || answer.length > TEXT_MAX ? { answerTruncated: true } : {}) } : {}),
    state: typeof q.state === "string" && STATE.test(q.state) ? q.state : "", ...(q.erased === true ? { erased: true } : {}),
    ...(isOwn(q.from, own) ? { fromHere: true } : {}) };
}

/**
 * One network agent's requests, newest first. deps: net (the network module; connectionOf is read), get (Core's GET, the host's daemon()).
 * -> { available, requests: [{ id, at, from, to, fromAddress?, toAddress?, text, truncated?, answer?, answerTruncated?, state, erased?,
 * fromHere? }], more?, moreUnknown?, partial? }, or { available: false, requests: [], why } for anything that isn't a good read.
 * @param {{ net: any, get: (path: string) => Promise<{ status: number, body: any }> }} deps @param {string} agentId
 * @param {{ before?: string, limit?: number }} [o]
 */
export async function readNetworkRequests(deps, agentId, o = {}) {
  /** @type {Set<string> | null} */ let own = null;   // this Studio's own seats, from the read that named the agent: one set per page
  return readAgentExchanges(deps, agentId, o, { path: "/api/network/requests", list: "requests",
    project: (q, found) => project(q, own ??= new Set((Array.isArray(found?.ownSeats) ? found.ownSeats : []).filter((s) => typeof s === "string" && s))) });
}
