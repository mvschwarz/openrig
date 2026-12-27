// @ts-check
// A network agent's requests with other agents and people (asked of it, asked by it, its questions to its person), for its Conversation
// beside its messages (web/places/agents/network-requests.mjs): Core's GET /api/network/requests, which reads them through the enrolled
// account with that installation's key. Read-only; it never claims, answers or makes a request. Read exactly as its messages are
// (network-messages.mjs readAgentExchanges): the agent by its current connection only, through the network of the same roster read; anything
// that isn't a good read is unavailable with its reason, never none.
//
// The page gets each request's ref (its id), when it was made, each side's name and, where it has one, its agent address, the ask, the
// answer, the state, and whether either was cut; never a connection id. Whether one is already in the Conversation as a row this machine
// holds is the page's to tell, by the request itself (its ref's key against each row's hubKey, web/places/agents/network-messages.mjs
// threadEntries), never by which side sent it: a row that isn't there, or couldn't be read, leaves the request shown.

import { readAgentExchanges, line, nameOf, addressOf, TEXT_MAX } from "./network-messages.mjs";

const STATE = /^[a-z][a-z_]{0,39}$/;

/** A side as a person reads it: a person's own side (sender) by the person's name, else as a message side is named. @param {any} s */
const sideName = (s) => (s?.sender === true ? line(s?.display, 200) || line(s?.label, 200) || "A person" : nameOf(s));

/** One of Core's requests as the page gets it, or null. @param {any} q */
function project(q) {
  const id = line(q?.ref, 120), at = line(q?.created_at, 40);
  if (!id || !at || !Number.isFinite(Date.parse(at))) return null;
  const text = typeof q?.request?.text === "string" ? q.request.text : "", answer = typeof q?.answer?.text === "string" ? q.answer.text : "";
  const fromAddress = q.from?.sender === true ? "" : addressOf(q.from), toAddress = q.to?.sender === true ? "" : addressOf(q.to);
  return { id, at, from: sideName(q.from), to: sideName(q.to), ...(fromAddress ? { fromAddress } : {}), ...(toAddress ? { toAddress } : {}),
    text: text.slice(0, TEXT_MAX), ...(q.request?.truncated === true || text.length > TEXT_MAX ? { truncated: true } : {}),
    ...(answer ? { answer: answer.slice(0, TEXT_MAX), ...(q.answer?.truncated === true || answer.length > TEXT_MAX ? { answerTruncated: true } : {}) } : {}),
    state: typeof q.state === "string" && STATE.test(q.state) ? q.state : "", ...(q.erased === true ? { erased: true } : {}) };
}

/**
 * One network agent's requests, newest first. deps: net (the network module; connectionOf is read), get (Core's GET, the host's daemon()).
 * -> { available, requests: [{ id, at, from, to, fromAddress?, toAddress?, text, truncated?, answer?, answerTruncated?, state, erased? }],
 * more?, moreUnknown?, partial? }, or { available: false, requests: [], why } for anything that isn't a good read.
 * @param {{ net: any, get: (path: string) => Promise<{ status: number, body: any }> }} deps @param {string} agentId
 * @param {{ before?: string, limit?: number }} [o]
 */
export async function readNetworkRequests(deps, agentId, o = {}) {
  return readAgentExchanges(deps, agentId, o, { path: "/api/network/requests", list: "requests", project: (q) => project(q) });
}
