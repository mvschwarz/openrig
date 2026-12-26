// @ts-check
// A network agent's direct messages with other agents, for its Conversation (web/places/agents/network-messages.mjs): Core's
// GET /api/network/messages, which reads them through the enrolled account with that installation's key. Read-only; never a delivery.
// The agent is named by its CONNECTION id, the network's join-issued identity (the connection is what stays stable, not the
// address). The page gets each side's name and, where it has one, its agent address (shown as Work shows From -> To: the name, its
// address in the tooltip), and the text; never a connection id.
//
// Which connection is the agent's: net.connectionOf(agentId) -> { connection, network, ownSeats } | { why }, the network module's, from the team read's
// per-member connection for the opaque id it gave that member, and that read's network. That's the only source: an agent whose current
// connection can't be read has messages that are unknown, never ones found through older requests (their peer can be a former holder of
// the place).
// Anything that isn't a good read is unavailable with its reason, and the Conversation says so above its requests.

import { shownAddress } from "../../../web/places/agents/address.mjs";

/** Why a read gave no messages, as Core's route says it (routes/network-messages.ts), plus Studio's own connection_unknown: never a list. */
export const READ_REASONS = new Set(["connection_unknown", "not_offered", "not_enrolled", "ended", "refused", "unavailable", "unexpected"]);

// Opaque, as Core stores it: any con-prefixed id of safe characters, never parsed.
export const CONNECTION = /^con[_A-Za-z0-9-]{1,79}$/;
// The account's cursor, opaque as Core passes it: at most 64 printable ASCII characters, never parsed.
const CURSOR = /^[\x21-\x7e]{1,64}$/;
const NETWORK = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
export const TEXT_MAX = 16_000;

/** @param {unknown} v @param {number} max */
export const line = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");
/** A side as a person reads it: its name on the network (the account's display, else label, else name), never its seat. @param {any} s */
export const nameOf = (s) => line(s?.display, 200) || line(s?.label, 200) || line(s?.name, 120) || "An agent";

/** A side's agent address (pod-seat@rig@location, or pod-seat@rig, byte-exact), or "": never the flat slug@n-<id>. Core passes the
 *  account's `address` and `seat` through with no grammar of its own; the one address rule every page shows by (web/places/agents/address.mjs)
 *  decides, the address first, else the seat where it is an address. @param {any} s */
export const addressOf = (s) => shownAddress(s?.address) || shownAddress(s?.seat);

/** One of Core's messages as the page gets it, or null. @param {any} m */
function project(m) {
  const id = line(m?.id, 120), at = line(m?.at, 40);
  if (!id || !at || !Number.isFinite(Date.parse(at))) return null;
  const text = typeof m?.text?.text === "string" ? m.text.text : "";
  const fromAddress = addressOf(m.from), toAddress = addressOf(m.to);
  return { id, at, from: nameOf(m.from), to: nameOf(m.to), ...(fromAddress ? { fromAddress } : {}), ...(toAddress ? { toAddress } : {}), text: text.slice(0, TEXT_MAX), ...(m.text?.truncated === true || text.length > TEXT_MAX ? { truncated: true } : {}) };
}

/**
 * One network agent's direct messages, newest first. deps: net (the network module; connectionOf is read), get (Core's
 * GET, the host's daemon()). -> { available, messages: [{ id, at, from, to, fromAddress?, toAddress?, text, truncated? }], more?, moreUnknown?, partial? }
 * (partial: some of this page's messages couldn't be read, by Core or here, and aren't listed). Anything that isn't a good read
 * (no connection for the agent yet, no enrollment, an older account, Core or the account out of reach) is { available: false, messages: [], why },
 * why being Core's reason (READ_REASONS) or ours: the page says the messages couldn't be shown, never that there are none.
 * @param {{ net: any, get: (path: string) => Promise<{ status: number, body: any }> }} deps @param {string} agentId
 * @param {{ before?: string, limit?: number }} [o]
 */
export async function readNetworkMessages(deps, agentId, o = {}) {
  return readAgentExchanges(deps, agentId, o, { path: "/api/network/messages", list: "messages", project });
}

/**
 * One page of a network agent's exchanges from Core (readNetworkMessages; its requests, network-requests.mjs): the agent by its current
 * connection, through the network of the same roster read, and Core's answer read into { available, <list>: [...], more?, moreUnknown?,
 * partial? } or { available: false, <list>: [], why }. `project(entry, found)` turns each of Core's entries into what the page gets (null:
 * one that can't be shown, left out and the page partial); found is the network module's answer for the agent ({ connection, network, ... }).
 * @template T
 * @param {{ net: any, get: (path: string) => Promise<{ status: number, body: any }> }} deps @param {string} agentId
 * @param {{ before?: string, limit?: number }} o
 * @param {{ path: string, list: string, project: (entry: any, found: any) => T | null }} kind
 */
export async function readAgentExchanges({ net, get }, agentId, { before = "", limit = 20 } = {}, { path, list, project: projectOne }) {
  const none = (/** @type {string} */ why) => ({ available: false, [list]: [], why: READ_REASONS.has(why) ? why : "unavailable" });
  if (!net || typeof get !== "function") return none("unavailable");
  // The agent's current connection, from the network module (above): the only way it's named. The module answers { connection, network }
  // (the hub's own connection, kept as sent, and the network of the same roster read) or { why } (none listed, unknown, or this Studio's
  // own seat).
  let found = null;
  if (typeof net.connectionOf === "function") { try { found = await net.connectionOf(agentId); } catch { found = null; } }
  const connection = typeof found?.connection === "string" && CONNECTION.test(found.connection) ? found.connection : "";
  // Only the agent's current connection names it. Without it, its exchanges are unknown: never a connection picked from older requests,
  // whose peer can be a former holder of the agent's place (requests can come from a kept roster).
  if (!connection) return none("connection_unknown");
  // The network this Studio shows (the binding's), from the roster read that gave the connection, so Core reads through that enrollment
  // and never another, and never a connection from one network's roster on another network. Always named: only a named network's
  // "no such agent" is none (Core reads an unnamed one as can't-tell), and without the network they're unread, never none.
  const network = typeof found?.network?.id === "string" && NETWORK.test(found.network.id) ? found.network.id : "";
  if (!network) return none("unavailable");
  const q = new URLSearchParams([["connection", connection], ["network", network]]);
  for (const [k, v] of Object.entries({ limit: String(Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 20))),
    ...(before && CURSOR.test(before) ? { before } : {}) })) q.set(k, v);
  let r;
  try { r = await get(`${path}?${q}`); } catch { return none("unavailable"); }
  if (r?.status !== 200 || r.body?.available !== true || !Array.isArray(r.body?.[list])) return none(r?.status === 200 ? String(r.body?.reason ?? "") : "unavailable");
  const items = r.body[list].map((/** @type {any} */ x) => projectOne(x, found)).filter(Boolean);
  // Some of the page's entries weren't read: Core says so (partial: one it couldn't read, or past the limit), or one Core sent can't be
  // shown here. The readable ones are kept, and the page never reads as the whole history.
  const partial = !!r.body.partial || items.length < r.body[list].length;
  // Older ones: a cursor (more), none (null or absent: the history is complete), or one that can't be read (Core's nextUnreadable, or
  // a next outside the bound): moreUnknown, never complete.
  const next = r.body.next, more = typeof next === "string" && CURSOR.test(next);
  const moreUnknown = !more && (r.body.nextUnreadable === true || (next !== null && next !== undefined));
  return { available: true, [list]: items, ...(more ? { more: true } : {}), ...(moreUnknown ? { moreUnknown: true } : {}), ...(partial ? { partial: true } : {}) };
}
